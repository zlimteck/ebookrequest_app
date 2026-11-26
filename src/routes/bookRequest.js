import express from 'express';
import {
  createBookRequest,
  getUserRequests,
  getAllRequests,
  updateRequestStatus,
  addDownloadLink,
  deleteRequest,
  markAsDownloaded,
  downloadEbook,
  reportRequest,
  getRequestQuota,
  updateAdminComment,
  updateUserComment,
  editUserRequest,
  addComment,
  markCommentsSeen,
  directDownloadRequest,
  getMetadataCandidates,
  applyMetadataCandidate,
  sendEbookByEmail,
} from '../controllers/bookRequestController.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import upload from '../middleware/upload.js';
import BookRequest from '../models/BookRequest.js';

const router = express.Router();

// changedBy connus des connecteurs automatiques (statusHistory, entrée 'completed') —
// voir fourtouticiService.js, annasArchiveService.js, prowlarrDownloadService.js,
// valentineService.js (auto) et bookRequestController.js ('système', déjà disponible).
const AUTO_CHANGED_BY = new Set(['fourtoutici', 'annas-archive', 'prowlarr', 'valentine', 'système']);

// ── Vérification doublon ───────────────────────────────────────────────────────
// Retourne la demande existante (tout utilisateur, y compris soi-même) pour ce
// titre+auteur, si elle existe. Les demandes annulées sont ignorées (peuvent
// être re-demandées).
router.get('/check-duplicate', requireAuth, async (req, res) => {
  try {
    const { title, author } = req.query;
    if (!title || !author) return res.status(400).json({ success: false, duplicate: false });

    // Échapper les caractères spéciaux regex
    const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const existing = await BookRequest.findOne({
      title: { $regex: `^${escRe(title.trim())}$`, $options: 'i' },
      author: { $regex: `^${escRe(author.trim())}$`, $options: 'i' },
      status: { $nin: ['canceled'] },
    }).select('status createdAt').lean();

    if (!existing) return res.json({ success: true, duplicate: false });

    return res.json({
      success: true,
      duplicate: true,
      status: existing.status,
      requestedAt: existing.createdAt,
    });
  } catch (err) {
    console.error('Erreur check-duplicate:', err);
    res.status(500).json({ success: false, duplicate: false });
  }
});

// Créer une nouvelle requête de livre
router.post('/', requireAuth, createBookRequest);

// ── Recherche directe sur les sources (bypass Google Books) ──────────────────
// Ouvert à tous les users connectés (contrairement aux routes équivalentes de
// /api/connectors, réservées aux admins et pensées pour un retry manuel).
// Peut être coupée par un admin (risque de ban de compte Valentine) — voir
// isDirectSearchEnabled().

// GET /api/requests/manual-mode-status — le front s'en sert pour savoir s'il
// doit proposer le bouton "Manuel" (point d'entrée à blanc). N'affecte pas le
// formulaire partagé pré-rempli après sélection en recherche détaillée.
router.get('/manual-mode-status', requireAuth, async (req, res) => {
  try {
    const ConnectorSettings = (await import('../models/ConnectorSettings.js')).default;
    const doc = await ConnectorSettings.findOne({ service: 'manualMode' }).lean();
    res.json({ enabled: doc?.enabled ?? true });
  } catch {
    res.json({ enabled: true });
  }
});

// GET /api/requests/activity — flux d'activité de l'instance (derniers livres
// complétés, tous utilisateurs confondus), anonymisé, désactivable par un admin.
// Voir issue #40.
router.get('/activity', requireAuth, async (req, res) => {
  try {
    const ConnectorSettings = (await import('../models/ConnectorSettings.js')).default;
    const settingsDoc = await ConnectorSettings.findOne({ service: 'activityFeed' }).lean();
    const enabled = settingsDoc?.enabled ?? true;
    if (!enabled) return res.json({ enabled: false, items: [], total: 0, page: 1, pages: 0 });

    const limit = Math.min(parseInt(req.query.limit, 10) || 20, 50);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const filter = { status: 'completed' };
    if (['ebook', 'comic', 'manga'].includes(req.query.category)) filter.category = req.query.category;

    const DownloadLog = (await import('../models/DownloadLog.js')).default;
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [items, total, stats, connectorCounts, manualCount] = await Promise.all([
      BookRequest.find(filter)
        .sort({ completedAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .select('title author thumbnail completedAt category format statusHistory')
        .lean(),
      BookRequest.countDocuments(filter),
      // Stats agrégées uniquement (aucun nom d'utilisateur) — voir issue #40.
      BookRequest.aggregate([
        // Les stats globales restent sur l'ensemble complété (pas filtrées par
        // catégorie), pour ne pas donner l'impression que l'instance est plus
        // ou moins active selon le filtre affiché.
        { $match: { status: 'completed' } },
        {
          $facet: {
            thisMonth: [
              { $match: { completedAt: { $gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1) } } },
              { $count: 'count' },
            ],
            byCategory: [
              { $group: { _id: '$category', count: { $sum: 1 } } },
            ],
            dailyTrend: [
              { $match: { completedAt: { $gte: thirtyDaysAgo } } },
              { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$completedAt' } }, count: { $sum: 1 } } },
              { $sort: { _id: 1 } },
            ],
            bestMonth: [
              { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$completedAt' } }, count: { $sum: 1 } } },
              { $sort: { count: -1 } },
              { $limit: 1 },
            ],
            overallTotal: [{ $count: 'count' }],
          },
        },
      ]),
      // Répartition par connecteur (téléchargements auto réussis) — DownloadLog
      // ne couvre pas les ajouts manuels admin, comptés séparément ci-dessous.
      DownloadLog.aggregate([
        { $match: { success: true } },
        { $group: { _id: '$connector', count: { $sum: 1 } } },
      ]),
      BookRequest.countDocuments({ status: 'completed', statusHistory: { $elemMatch: { status: 'completed' } } }),
    ]);

    // Zéro-remplissage des 30 derniers jours : l'agrégation ne renvoie que les
    // jours avec au moins une complétion, sinon la courbe aurait des trous.
    const dailyTrendByDate = Object.fromEntries((stats[0]?.dailyTrend || []).map(d => [d._id, d.count]));
    const dailyTrend = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateKey = d.toISOString().slice(0, 10);
      dailyTrend.push({ date: dateKey, count: dailyTrendByDate[dateKey] || 0 });
    }

    res.json({
      enabled: true,
      // Anonymisé par défaut (voir issue #40) : aucun nom d'utilisateur exposé.
      items: items.map(r => ({
        title: r.title,
        author: r.author,
        thumbnail: r.thumbnail || '',
        completedAt: r.completedAt,
        category: r.category || 'ebook',
        format: r.format || '',
        // Les connecteurs automatiques poussent eux aussi une entrée
        // statusHistory 'completed', identifiable par changedBy — seule une
        // entrée 'completed' avec un changedBy hors de cette liste (un admin
        // réel) signale un ajout manuel.
        origin: (r.statusHistory || []).some(h => h.status === 'completed' && !AUTO_CHANGED_BY.has(h.changedBy)) ? 'manual' : 'auto',
      })),
      total,
      page,
      pages: Math.ceil(total / limit),
      stats: {
        totalCompleted: stats[0]?.overallTotal?.[0]?.count || 0,
        completedThisMonth: stats[0]?.thisMonth?.[0]?.count || 0,
        byCategory: Object.fromEntries((stats[0]?.byCategory || []).map(c => [c._id || 'ebook', c.count])),
        dailyTrend,
        bestMonth: stats[0]?.bestMonth?.[0] ? { month: stats[0].bestMonth[0]._id, count: stats[0].bestMonth[0].count } : null,
        byConnector: Object.fromEntries(connectorCounts.map(c => [c._id, c.count])),
        manualCount,
      },
    });
  } catch {
    res.status(500).json({ enabled: false, items: [], total: 0, page: 1, pages: 0 });
  }
});

// GET /api/requests/direct-search-status — le front s'en sert pour savoir
// s'il doit même proposer le bouton "Recherche directe".
router.get('/direct-search-status', requireAuth, async (req, res) => {
  try {
    const { isDirectSearchEnabled } = await import('../services/valentineService.js');
    res.json({ enabled: await isDirectSearchEnabled() });
  } catch {
    res.json({ enabled: false });
  }
});

// GET /api/requests/valentine-source-status — le front s'en sert pour savoir
// s'il doit proposer les onglets Titre/Auteur/Série dans la recherche directe
// (indépendant de directSearchEnabled ci-dessus, qui coupe toute la fonctionnalité
// "Recherche directe" ; ici on ne masque que la partie Valentine si le connecteur
// lui-même est désactivé — même logique que manual-mode-status, ouvert à tous les
// users connectés contrairement aux routes /api/connectors équivalentes réservées admin).
router.get('/valentine-source-status', requireAuth, async (req, res) => {
  try {
    const ConnectorSettings = (await import('../models/ConnectorSettings.js')).default;
    const doc = await ConnectorSettings.findOne({ service: 'valentine' }).lean();
    res.json({ enabled: doc?.enabled ?? false });
  } catch {
    res.json({ enabled: false });
  }
});

// GET /api/requests/fourtoutici-source-status — pareil que ci-dessus, pour
// l'onglet "Fourtoutici".
router.get('/fourtoutici-source-status', requireAuth, async (req, res) => {
  try {
    const ConnectorSettings = (await import('../models/ConnectorSettings.js')).default;
    const doc = await ConnectorSettings.findOne({ service: 'fourtoutici' }).lean();
    res.json({ enabled: doc?.enabled ?? false });
  } catch {
    res.json({ enabled: false });
  }
});

// GET /api/requests/prowlarr-source-status — pareil, pour l'onglet "Prowlarr".
router.get('/prowlarr-source-status', requireAuth, async (req, res) => {
  try {
    const ConnectorSettings = (await import('../models/ConnectorSettings.js')).default;
    const doc = await ConnectorSettings.findOne({ service: 'prowlarr' }).lean();
    res.json({ enabled: doc?.enabled ?? false });
  } catch {
    res.json({ enabled: false });
  }
});

// GET /api/requests/prowlarr-search?q=... — recherche directe, un seul champ
// plat comme Fourtoutici (pas de notion d'auteur/série exploitable côté
// indexeurs torrent). Résultats limités au protocole torrent (seul pris en
// charge par le téléchargement, voir prowlarrDownloadService.js) — un
// résultat NZB serait trouvé mais jamais exploitable ensuite.
router.get('/prowlarr-search', requireAuth, async (req, res) => {
  try {
    const { getProwlarrConfig, searchProwlarr } = await import('../services/prowlarrService.js');
    const cfg = await getProwlarrConfig();
    if (!cfg.enabled) {
      return res.json({ results: [], unavailable: true, error: 'Prowlarr est désactivé par un administrateur.' });
    }

    const query = (req.query.q || '').trim();
    if (query.length < 2) {
      return res.status(400).json({ error: 'Requête trop courte (2 caractères minimum).' });
    }

    const { results } = await searchProwlarr(query);
    const mapped = results
      .filter(r => r.protocol === 'torrent' && r.guid)
      .map(r => ({
        id: r.guid,
        title: r.title,
        author: '',
        guid: r.guid,
        indexerId: r.indexerId,
        indexer: r.indexer,
        downloadUrl: r.downloadUrl,
        size: r.size,
        seeders: r.seeders,
      }));

    res.json({ results: mapped });
  } catch (err) {
    console.error(`[prowlarr-search] q=${req.query.q} :`, err.message);
    res.json({ results: [], unavailable: true, error: err.message });
  }
});

// GET /api/requests/direct-search?mode=title|author|series&q=...
router.get('/direct-search', requireAuth, async (req, res) => {
  try {
    const { isDirectSearchEnabled, searchValentineTitlesFast, searchValentineMatches } = await import('../services/valentineService.js');
    if (!(await isDirectSearchEnabled())) {
      return res.json({ results: [], unavailable: true, error: 'La recherche directe a été désactivée par un administrateur.' });
    }

    const modeParam = req.query.mode;
    const mode = ['author', 'series'].includes(modeParam) ? modeParam : 'title';
    const query = (req.query.q || '').trim();
    if (query.length < 2) {
      return res.status(400).json({ error: 'Requête trop courte (2 caractères minimum).' });
    }

    if (mode === 'author' || mode === 'series') {
      const matches = await searchValentineMatches(query, mode, req.user.id);
      return res.json({ mode, matches });
    }

    const results = await searchValentineTitlesFast(query, req.user.id);
    res.json({ mode: 'title', results });
  } catch (err) {
    console.error(`[direct-search] mode=${req.query.mode} q=${req.query.q} :`, err.message);
    // 200 volontaire : le front distingue « aucun résultat » de « source injoignable »
    res.json({ results: [], unavailable: true, error: err.message });
  }
});

// GET /api/requests/direct-search-books?type=author|series&url=...&name=...
// 2e temps de la recherche auteur/série : liste (et enrichit) les livres de
// la fiche choisie par l'utilisateur, une fois qu'il a cliqué sur le bon
// résultat de /direct-search.
router.get('/direct-search-books', requireAuth, async (req, res) => {
  try {
    const { isDirectSearchEnabled, getValentineListingBooks } = await import('../services/valentineService.js');
    if (!(await isDirectSearchEnabled())) {
      return res.json({ results: [], unavailable: true, error: 'La recherche directe a été désactivée par un administrateur.' });
    }

    const type = req.query.type === 'series' ? 'series' : 'author';
    const pageUrl = (req.query.url || '').trim();
    const name = (req.query.name || '').trim();
    if (!pageUrl.startsWith('/') || pageUrl.includes('://')) {
      return res.status(400).json({ error: 'URL invalide.' });
    }

    const results = await getValentineListingBooks(pageUrl, type, name, req.user.id);
    res.json({ results });
  } catch (err) {
    console.error(`[direct-search-books] type=${req.query.type} url=${req.query.url} :`, err.message);
    res.json({ results: [], unavailable: true, error: err.message });
  }
});

// GET /api/requests/fourtoutici-search?q=...
// Recherche directe distincte de Valentine : un seul champ plat (pas de mode
// auteur/série, Fourtoutici n'a rien d'équivalent côté site). Gardée hors du
// gate isDirectSearchEnabled() de Valentine (ban-risque) — sans objet ici,
// Fourtoutici n'a ni quota ni protection anti-bot connue ; gate uniquement
// sur son propre interrupteur marche/arrêt.
router.get('/fourtoutici-search', requireAuth, async (req, res) => {
  try {
    const { getFourtouticiConfig, searchOnFourtoutici } = await import('../services/fourtouticiService.js');
    const cfg = await getFourtouticiConfig();
    if (!cfg.enabled) {
      return res.json({ results: [], unavailable: true, error: 'Fourtoutici est désactivé par un administrateur.' });
    }

    const query = (req.query.q || '').trim();
    if (query.length < 2) {
      return res.status(400).json({ error: 'Requête trop courte (2 caractères minimum).' });
    }

    const { results } = await searchOnFourtoutici(query);
    // Adapté à la forme attendue par DirectSourceSearch.jsx (mêmes clés que
    // les résultats Valentine en mode titre : id, title, author, cover, size)
    const mapped = results.map(r => ({
      id: r.fileId,
      title: r.title,
      author: r.author,
      // Fourtoutici n'impose aucun ordre "titre – auteur" côté uploadeurs
      // (voir fourtouticiService.js) : sans demande existante à comparer, on
      // ne peut pas deviner l'orientation ici comme le fait l'orchestrateur
      // automatique. On transmet donc les deux, pour que le front propose
      // d'inverser si le résultat affiché a l'air faux (ex. "Jacques Cellard"
      // pris pour un titre alors que c'est l'auteur).
      altTitle: r.altTitle,
      altAuthor: r.altAuthor,
      cover: r.cover,
      size: r.size,
      category: r.category,
    }));
    res.json({ results: mapped });
  } catch (err) {
    console.error(`[fourtoutici-search] q=${req.query.q} :`, err.message);
    // 200 volontaire : le front distingue « aucun résultat » de « source injoignable »
    res.json({ results: [], unavailable: true, error: err.message });
  }
});

// POST /api/requests/direct-download — crée la demande + télécharge tout de
// suite le livre choisi (ebookId Valentine), retour synchrone.
router.post('/direct-download', requireAuth, directDownloadRequest);

// GET /api/requests/:id/metadata-candidates — recherche Google Books, renvoie
// plusieurs candidats SANS rien sauvegarder (aperçu avant application).
router.get('/:id/metadata-candidates', requireAuth, getMetadataCandidates);

// POST /api/requests/:id/metadata-candidates/apply — applique le candidat
// choisi par l'utilisateur après aperçu.
router.post('/:id/metadata-candidates/apply', requireAuth, applyMetadataCandidate);

// Quota de demandes de l'utilisateur connecté
router.get('/quota', requireAuth, getRequestQuota);

// Récupérer les demandes de l'utilisateur connecté
router.get('/my-requests', requireAuth, getUserRequests);

// Récupérer toutes les demandes (admin uniquement)
router.get('/all', requireAuth, requireAdmin, getAllRequests);

// Mettre à jour le statut d'une demande (admin uniquement)
router.patch('/:id/status', requireAuth, requireAdmin, updateRequestStatus);

// Ajouter un lien de téléchargement ou uploader un fichier (admin uniquement)
router.patch('/:id/download-link',
  requireAuth,
  requireAdmin,
  upload.single('file'),
  addDownloadLink
);

// Télécharger un fichier ebook
router.get('/download/:id', requireAuth, downloadEbook);

// Envoyer un fichier ebook par email (pièce jointe) — propriétaire de la
// demande ou admin uniquement ; le contrôle fin se fait dans le contrôleur.
router.post('/:id/send-email', requireAuth, sendEbookByEmail);

// Marquer comme téléchargé
router.put('/:id/mark-downloaded', requireAuth, markAsDownloaded);

// Signaler un problème sur une demande
router.post('/:id/report', requireAuth, reportRequest);

router.delete('/:id', requireAuth, deleteRequest);
router.patch('/:id/user-edit', requireAuth, editUserRequest);

// Commentaire admin sur une demande
router.patch('/:id/comment', requireAuth, requireAdmin, updateAdminComment);

// Correction de catégorie par l'admin
router.patch('/:id/category', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { category } = req.body;
    if (!['ebook', 'manga', 'comic', ''].includes(category)) {
      return res.status(400).json({ error: 'Catégorie invalide' });
    }
    const BookRequest = (await import('../models/BookRequest.js')).default;
    const request = await BookRequest.findByIdAndUpdate(
      req.params.id,
      { $set: { category } },
      { new: true }
    );
    if (!request) return res.status(404).json({ error: 'Demande introuvable' });
    res.json({ success: true, category: request.category });
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// GET /api/requests/calibre/shelf-targets — liste des utilisateurs ciblables
// pour le multishelf multi-utilisateurs (Calibre-Web activé) + leurs étagères
// configurées. Sert à peupler le sélecteur admin, aussi bien pour l'envoi a
// posteriori que pour la création de demande.
router.get('/calibre/shelf-targets', requireAuth, requireAdmin, async (req, res) => {
  try {
    const User = (await import('../models/User.js')).default;
    const users = await User.find(
      { 'calibreWeb.enabled': true, 'calibreWeb.url': { $ne: '' } },
      'username calibreWeb.shelves'
    ).sort({ username: 1 });
    res.json(users.map(u => ({
      _id: u._id,
      username: u.username,
      shelves: (u.calibreWeb?.shelves || []).map(s => ({ name: s.name, isDefault: s.isDefault })),
    })));
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// POST /api/requests/:id/extra-shelves — pousse (a posteriori) un livre déjà
// complété vers les étagères de comptes Calibre-Web d'autres utilisateurs,
// en plus du push normal vers les étagères du propriétaire de la demande.
// Ne fait PAS de ré-upload : réutilise le calibreBookId déjà connu, ou le
// retrouve via le premier compte cible valide.
router.post('/:id/extra-shelves', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { targets } = req.body;
    if (!Array.isArray(targets) || !targets.length) {
      return res.status(400).json({ error: 'Liste de cibles manquante' });
    }

    const request = await BookRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ error: 'Demande introuvable' });
    if (request.status !== 'completed' || !request.filePath) {
      return res.status(400).json({ error: 'Cette demande n\'est pas encore disponible dans Calibre' });
    }

    const User = (await import('../models/User.js')).default;
    const { decrypt } = await import('../services/cryptoService.js');
    const { pushBookToUserShelves, resolveCalibreBookId } = await import('../services/calibreService.js');

    const cleanedTargets = targets
      .filter(t => t?.userId)
      .map(t => ({
        userId: String(t.userId),
        shelves: Array.isArray(t.shelves)
          ? t.shelves.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim())
          : [],
      }));
    if (!cleanedTargets.length) {
      return res.status(400).json({ error: 'Aucune cible valide fournie' });
    }

    const targetUsers = await User.find({ _id: { $in: cleanedTargets.map(t => t.userId) } });
    const usersById = new Map(targetUsers.map(u => [u._id.toString(), u]));
    const owner = await User.findById(request.user).select('calibreWeb');

    // calibreBookId : déjà connu (push du propriétaire) sinon retrouvé via le
    // premier compte Calibre-Web valide parmi les cibles.
    let calibreBookId = request.calibrePush?.calibreBookId || null;
    if (!calibreBookId) {
      for (const t of cleanedTargets) {
        const u = usersById.get(t.userId);
        const cfg = u?.calibreWeb;
        if (!cfg?.enabled || !cfg?.url) continue;
        try {
          const password = decrypt(cfg.password || '') ?? cfg.password;
          calibreBookId = await resolveCalibreBookId(request, cfg.url.replace(/\/$/, ''), cfg.username, password, { patient: true });
          if (calibreBookId) break;
        } catch {}
      }
    }
    if (!calibreBookId) {
      // Toujours introuvable chez les comptes ciblés : probablement pas encore
      // dans Calibre du tout (ou plus : ID périmé). Upload complet plutôt
      // qu'échouer — via le compte du propriétaire de la demande en priorité
      // ("son" livre), sinon le premier compte ciblé qui a Calibre-Web configuré.
      const uploaderUser = owner?.calibreWeb?.enabled && owner?.calibreWeb?.url
        ? owner
        : targetUsers.find(u => u.calibreWeb?.enabled && u.calibreWeb?.url);

      if (uploaderUser) {
        const { pushToCalibre } = await import('../services/calibreService.js');
        const { bookFileExists } = await import('../services/fileStorageService.js');
        if (await bookFileExists(request.filePath)) {
          try {
            // Étagères du propriétaire lui-même au passage, si c'est son compte
            // qui sert à l'upload — pas de raison de les perdre au passage.
            const ownerShelves = uploaderUser._id.toString() === request.user.toString()
              ? (request.selectedShelves || [])
              : [];
            const result = await pushToCalibre(uploaderUser, request.filePath, request.title, ownerShelves);
            calibreBookId = result?.calibreBookId || null;
            if (calibreBookId && uploaderUser._id.toString() === request.user.toString()) {
              request.selectedShelves = ownerShelves;
              request.calibrePush = {
                status: result.shelfResult?.failed?.length ? 'partial' : 'success',
                error: result.shelfResult?.failed?.length
                  ? `Étagère(s) en échec : ${result.shelfResult.failed.map(f => f.name).join(', ')}`
                  : null,
                pushedAt: new Date(),
                calibreBookId,
              };
            }
          } catch {}
        }
      }
    }
    if (!calibreBookId) {
      return res.status(404).json({ error: 'Livre introuvable côté Calibre-Web — vérifiez qu\'au moins un des comptes ciblés a accès à la bibliothèque.' });
    }

    const existingByUser = new Map((request.extraShelfTargets || []).map(e => [e.user.toString(), e]));
    const results = [];

    for (const t of cleanedTargets) {
      const targetUser = usersById.get(t.userId);
      if (!targetUser) {
        results.push({ userId: t.userId, status: 'failed', error: 'Utilisateur introuvable' });
        continue;
      }
      if (!targetUser.calibreWeb?.enabled || !targetUser.calibreWeb?.url) {
        const entry = { user: targetUser._id, username: targetUser.username, shelves: t.shelves, status: 'failed', error: 'Calibre-Web non configuré pour cet utilisateur', pushedAt: new Date() };
        existingByUser.set(t.userId, entry);
        results.push({ userId: t.userId, username: targetUser.username, status: 'failed', error: entry.error });
        continue;
      }
      const previousEntry = existingByUser.get(t.userId);
      const previousShelves = previousEntry?.shelves || [];
      try {
        const shelfResult = await pushBookToUserShelves(targetUser, calibreBookId, t.shelves, previousShelves);
        const status = shelfResult.failed.length ? 'partial' : 'success';
        const error = shelfResult.failed.length ? `Échec sur : ${shelfResult.failed.map(f => f.name).join(', ')}` : null;
        existingByUser.set(t.userId, { user: targetUser._id, username: targetUser.username, shelves: t.shelves, status, error, pushedAt: new Date() });
        results.push({ userId: t.userId, username: targetUser.username, status, ...shelfResult });
      } catch (err) {
        existingByUser.set(t.userId, { user: targetUser._id, username: targetUser.username, shelves: t.shelves, status: 'failed', error: err.message, pushedAt: new Date() });
        results.push({ userId: t.userId, username: targetUser.username, status: 'failed', error: err.message });
      }
    }

    request.extraShelfTargets = [...existingByUser.values()];
    request.markModified('extraShelfTargets');
    await request.save();

    res.json({ success: true, calibreBookId, results });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Erreur lors de l\'envoi vers les étagères additionnelles' });
  }
});

// Commentaire utilisateur sur sa propre demande
router.patch('/:id/user-comment', requireAuth, updateUserComment);

// Fil de commentaires
router.post('/:id/comments', requireAuth, addComment);
router.post('/:id/comments/seen', requireAuth, markCommentsSeen);

// ── Conversion de format ──────────────────────────────────────────────────────

// GET /api/requests/:id/convert-formats — formats disponibles + taille du fichier source
router.get('/:id/convert-formats', requireAuth, async (req, res) => {
  try {
    const request = await BookRequest.findById(req.params.id).lean();
    if (!request) return res.status(404).json({ error: 'Demande introuvable' });

    const fp = request.filePath;
    if (!fp) return res.json({ formats: [], sourceFormat: null, fileSize: null });

    const ext = fp.split('.').pop().toLowerCase();
    const { EBOOK_CONVERT_FORMATS, COMIC_CONVERT_FORMATS } = await import('../services/calibreConvertService.js');
    const { getBookFileSize } = await import('../services/fileStorageService.js');

    let fileSize = null;
    try { fileSize = await getBookFileSize(fp); } catch {}

    let formats = [];
    let type = null;
    if (['epub', 'mobi', 'azw3', 'fb2'].includes(ext)) {
      type = 'ebook';
      formats = EBOOK_CONVERT_FORMATS.filter(f => f !== ext);
    } else if (['cbz', 'cbr'].includes(ext)) {
      type = 'comic';
      formats = COMIC_CONVERT_FORMATS;
    } else if (ext === 'pdf') {
      type = 'pdf';
      formats = [];
    }

    res.json({ formats, sourceFormat: ext, type, fileSize });
  } catch (err) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// POST /api/requests/:id/convert?format=mobi — déclenche la conversion (timeout 3min)
router.post('/:id/convert', requireAuth, async (req, res) => {
  req.setTimeout(180000); // 3 minutes max pour la conversion
  try {
    const { format } = req.query;
    if (!format) return res.status(400).json({ error: 'Format cible requis (?format=...)' });

    const request = await BookRequest.findById(req.params.id).lean();
    if (!request) return res.status(404).json({ error: 'Demande introuvable' });
    if (!request.filePath) return res.status(400).json({ error: 'Fichier source indisponible' });

    const srcExt = request.filePath.split('.').pop().toLowerCase();
    const { default: fs } = await import('fs');
    const { bookFileExists, ensureLocalCopy } = await import('../services/fileStorageService.js');

    if (!(await bookFileExists(request.filePath))) return res.status(404).json({ error: 'Fichier source introuvable sur le serveur' });

    // ebook-convert/cbzToPdf exigent un VRAI fichier sur disque — en mode
    // distant, ensureLocalCopy en rapatrie une copie temporaire (supprimée
    // juste après, isTemp indique si c'est le cas ou si c'est déjà le
    // fichier réel local, qu'il ne faut alors jamais supprimer).
    const { path: srcPath, isTemp } = await ensureLocalCopy(request.filePath);

    const targetFmt = format.toLowerCase();
    let convertedPath;
    try {
      if (['cbz', 'cbr'].includes(srcExt) && targetFmt === 'pdf') {
        // CBZ → PDF en Node.js pur
        const { cbzToPdf } = await import('../services/cbzToPdfService.js');
        convertedPath = await cbzToPdf(srcPath, request.title);
      } else {
        // Ebook → autre format via Calibre-Web
        const { convertViaCalibреWeb } = await import('../services/calibreConvertService.js');
        convertedPath = await convertViaCalibреWeb(srcPath, srcExt, targetFmt, request.title);
      }
    } finally {
      if (isTemp) fs.rm(srcPath, { force: true }, () => {});
    }

    // Envoyer le fichier
    const filename = `${request.title.replace(/[^a-z0-9 .-]/gi, '_')}.${targetFmt}`;
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(filename)}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    const fileStream = fs.createReadStream(convertedPath);
    fileStream.pipe(res);
    fileStream.on('error', () => res.status(500).end());

  } catch (err) {
    console.error('[convert]', err.message);
    const status = err.message.includes('Calibre-Web') ? 503 : 500;
    res.status(status).json({ error: err.message });
  }
});

export default router;