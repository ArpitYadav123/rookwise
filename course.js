// RookWise Course Engine (GPL-3.0) — Batch 0B
// Features:
//  - Safe IndexedDB v2 storage (rookwise_course_db) with auto-offered Export Backup before migration
//  - Leitner 5-box spaced-repetition wrong-answer queue (global Due Reviews + per-lesson)
//  - Cross-lesson Mixed Review (8-puzzle set)
//  - Per-lesson Accuracy %, Mastery Tiers, Streaks & 7-Day Weekly Summary
//  - Full Coach Drill runner & auto-grader (sets Elo, injects live banner in #tab-coach, grades via moveRecords)
//  - Drop-in Lichess CC0 puzzle pack support (including animated setupMove from preFen)

const LEGACY_V0A_KEY = 'rookwise_course_v0a_progress';
const LEGACY_V0A_BACKUP_KEY = 'rookwise_course_v0a_backup';
const COURSE_DB_NAME = 'rookwise_course_db';
const COURSE_DB_VERSION = 2;
const LEITNER_DAYS = { 1: 1, 2: 2, 3: 5, 4: 12, 5: 30 };

function todayKey(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dayLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dt.getDay()];
}

function daysFromNowIso(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString();
}

// ==================== COURSE INDEXEDDB LAYER ====================
class CourseStore {
  constructor() {
    this.db = null;
    this.fallback = false;
    this.mem = { lessons: {}, srs: {}, daily: {}, meta: {} };
  }

  async init() {
    try {
      this.db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(COURSE_DB_NAME, COURSE_DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains('lessons')) db.createObjectStore('lessons', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('srs')) db.createObjectStore('srs', { keyPath: 'id' });
          if (!db.objectStoreNames.contains('daily')) db.createObjectStore('daily', { keyPath: 'date' });
          if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } catch {
      this.fallback = true;
      try {
        const raw = localStorage.getItem('rookwise_course_v2_fallback');
        if (raw) this.mem = JSON.parse(raw);
      } catch {}
    }
  }

  _persistFallback() {
    if (!this.fallback) return;
    try { localStorage.setItem('rookwise_course_v2_fallback', JSON.stringify(this.mem)); } catch {}
  }

  async getAll(storeName) {
    if (this.fallback) return Object.values(this.mem[storeName] || {});
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  async get(storeName, key) {
    if (this.fallback) return (this.mem[storeName] || {})[key] || null;
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  async put(storeName, val) {
    if (this.fallback) {
      const k = storeName === 'daily' ? val.date : val.id;
      this.mem[storeName][k] = val;
      this._persistFallback();
      return;
    }
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(val);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async delete(storeName, key) {
    if (this.fallback) {
      delete (this.mem[storeName] || {})[key];
      this._persistFallback();
      return;
    }
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
}

export async function initCourse(app) {
  const root = document.getElementById('course-root');
  if (!root) return;

  const legacyWrap = document.getElementById('les-legacy-wrap');
  if (legacyWrap) legacyWrap.classList.add('hidden');

  const {
    Chess, Chessground, getPrefs, switchTab, coach, showToast, playSound,
    getDestsMap, askPromotion, dbGetAll, escapeHtml
  } = app;

  const store = new CourseStore();
  await store.init();

  // In-memory mirrors synced with IndexedDB
  let lessonMap = {}; // id -> { id, attempts, correct, solvedIds: {}, bestTestScore, testTotal, passedAt, drillPassed, drillBestMoves }
  let srsMap = {};    // `${lessonId}:${puzzleId}` -> { id, lessonId, puzzleId, box, dueAt, lapses, reviews, puzzle }
  let dailyMap = {};  // YYYY-MM-DD -> { date, solved, correct, attempts, tests, drills }
  let metaMap = {};   // id -> { id, ... }

  async function reloadStoreState() {
    const [lessonsArr, srsArr, dailyArr, metaArr] = await Promise.all([
      store.getAll('lessons'),
      store.getAll('srs'),
      store.getAll('daily'),
      store.getAll('meta'),
    ]);
    lessonMap = Object.fromEntries(lessonsArr.map((x) => [x.id, x]));
    srsMap = Object.fromEntries(srsArr.map((x) => [x.id, x]));
    dailyMap = Object.fromEntries(dailyArr.map((x) => [x.date, x]));
    metaMap = Object.fromEntries(metaArr.map((x) => [x.id, x]));
  }
  await reloadStoreState();

  function getLegacyV0aRaw() {
    try {
      const raw = localStorage.getItem(LEGACY_V0A_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  function needsMigrationPrompt() {
    if (metaMap.migration?.completed) return false;
    const v0a = getLegacyV0aRaw();
    if (!v0a) return false;
    const hasData = Object.keys(v0a.passedLessons || {}).length > 0 ||
      Object.keys(v0a.solvedPractice || {}).length > 0 ||
      (v0a.missedQueue || []).length > 0;
    return hasData;
  }

  async function exportFullBackupJson() {
    const prefs = getPrefs();
    let kv = [], reviews = [], explanations = [];
    try {
      kv = await dbGetAll('kv');
      reviews = await dbGetAll('reviews');
      explanations = await dbGetAll('explanations');
    } catch {}

    const payload = {
      schema: 'rookwise-full-backup-v2',
      exportedAt: new Date().toISOString(),
      prefs: { ...prefs, apiKey: '' }, // API key omitted for safety
      rookwiseDb: { kv, reviews, explanations },
      courseV0a: getLegacyV0aRaw(),
      courseV2: {
        lessons: Object.values(lessonMap),
        srs: Object.values(srsMap),
        daily: Object.values(dailyMap),
        meta: Object.values(metaMap),
      },
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `rookwise-course-backup-${todayKey()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    metaMap.lastBackup = { id: 'lastBackup', at: new Date().toISOString() };
    await store.put('meta', metaMap.lastBackup);
    showToast('Backup exported (API key omitted for safety).');
  }

  async function runSafeMigrationV2() {
    const v0a = getLegacyV0aRaw();
    if (v0a) {
      // Keep an untouched safety copy in localStorage
      try { localStorage.setItem(LEGACY_V0A_BACKUP_KEY, JSON.stringify(v0a)); } catch {}

      // Migrate passed lessons
      for (const [lid, info] of Object.entries(v0a.passedLessons || {})) {
        const cur = ensureLessonRecord(lid);
        cur.bestTestScore = Math.max(cur.bestTestScore || 0, info.bestScore || 0);
        cur.testTotal = info.total || 10;
        cur.passedAt = cur.passedAt || info.passedAt || new Date().toISOString();
        await store.put('lessons', cur);
      }

      // Migrate solved practice IDs (e.g. "L2.1-E1")
      for (const [pid, ok] of Object.entries(v0a.solvedPractice || {})) {
        if (!ok) continue;
        const lid = pid.split('-')[0];
        if (!lid) continue;
        const cur = ensureLessonRecord(lid);
        cur.solvedIds[pid] = true;
        cur.attempts = Math.max(cur.attempts, Object.keys(cur.solvedIds).length);
        cur.correct = Math.max(cur.correct, Object.keys(cur.solvedIds).length);
        await store.put('lessons', cur);
      }

      // Migrate missedQueue items into Box 1 SRS
      for (const m of (v0a.missedQueue || [])) {
        const key = `${m.lessonId}:${m.puzzleId}`;
        if (!srsMap[key]) {
          const rec = {
            id: key,
            lessonId: m.lessonId,
            puzzleId: m.puzzleId,
            box: 1,
            dueAt: new Date().toISOString(),
            lapses: 1,
            reviews: 0,
            puzzle: null, // hydrated automatically when lesson loads
          };
          srsMap[key] = rec;
          await store.put('srs', rec);
        }
      }
    }

    metaMap.migration = { id: 'migration', completed: true, migratedAt: new Date().toISOString() };
    await store.put('meta', metaMap.migration);
    await reloadStoreState();
    showToast('Upgraded safely to Course Storage v2!');
    renderRoadmap();
  }

  async function importCourseBackupFile(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const v2 = data.courseV2 || data;
      let count = 0;
      for (const item of (v2.lessons || [])) { await store.put('lessons', item); count++; }
      for (const item of (v2.srs || [])) { await store.put('srs', item); count++; }
      for (const item of (v2.daily || [])) { await store.put('daily', item); count++; }
      for (const item of (v2.meta || [])) { await store.put('meta', item); count++; }
      await reloadStoreState();
      showToast(`Imported ${count} course records!`);
      renderRoadmap();
    } catch (err) {
      showToast(`Import failed: ${err.message}`);
    }
  }

  // ==================== PROGRESS & ANALYTICS HELPERS ====================
  function ensureLessonRecord(lessonId) {
    if (!lessonMap[lessonId]) {
      lessonMap[lessonId] = {
        id: lessonId,
        attempts: 0,
        correct: 0,
        solvedIds: {},
        bestTestScore: 0,
        testTotal: 10,
        passedAt: null,
        drillPassed: false,
        drillBestMoves: 0,
      };
    }
    return lessonMap[lessonId];
  }

  async function recordDaily(delta = {}) {
    const key = todayKey();
    const cur = dailyMap[key] || { date: key, solved: 0, correct: 0, attempts: 0, tests: 0, drills: 0 };
    cur.solved += delta.solved || 0;
    cur.correct += delta.correct || 0;
    cur.attempts += delta.attempts || 0;
    cur.tests += delta.tests || 0;
    cur.drills += delta.drills || 0;
    dailyMap[key] = cur;
    await store.put('daily', cur);
  }

  async function recordPuzzleOutcome(lessonId, puzzle, wasCorrect) {
    const rec = ensureLessonRecord(lessonId);
    rec.attempts += 1;
    if (wasCorrect) {
      rec.correct += 1;
      rec.solvedIds[puzzle.id] = true;
    }
    await store.put('lessons', rec);
    await recordDaily({ solved: wasCorrect ? 1 : 0, correct: wasCorrect ? 1 : 0, attempts: 1 });

    // Update Leitner SRS queue
    const key = `${lessonId}:${puzzle.id}`;
    const existing = srsMap[key];
    if (!wasCorrect) {
      const next = {
        id: key,
        lessonId,
        puzzleId: puzzle.id,
        box: 1,
        dueAt: new Date().toISOString(),
        lapses: (existing?.lapses || 0) + 1,
        reviews: (existing?.reviews || 0) + 1,
        puzzle: clonePuzzlePayload(puzzle),
      };
      srsMap[key] = next;
      await store.put('srs', next);
    } else if (existing) {
      const nextBox = Math.min(5, (existing.box || 1) + 1);
      const next = {
        ...existing,
        box: nextBox,
        dueAt: daysFromNowIso(LEITNER_DAYS[nextBox]),
        reviews: (existing.reviews || 0) + 1,
        puzzle: existing.puzzle || clonePuzzlePayload(puzzle),
      };
      srsMap[key] = next;
      await store.put('srs', next);
    }
  }

  function clonePuzzlePayload(p) {
    return {
      id: p.id,
      band: p.band || 'medium',
      rating: p.rating || 900,
      preFen: p.preFen || null,
      setupMove: p.setupMove || null,
      fen: p.fen,
      moves: [...(p.moves || [])],
      san: [...(p.san || [])],
      hint: p.hint || '',
      explain: p.explain || '',
      source: p.source || 'hand-written-placeholder',
    };
  }

  function getDueSrsItems(lessonIdFilter = null) {
    const now = Date.now();
    return Object.values(srsMap)
      .filter((item) => {
        if (lessonIdFilter && item.lessonId !== lessonIdFilter) return false;
        return new Date(item.dueAt).getTime() <= now;
      })
      .sort((a, b) => (a.box - b.box) || (new Date(a.dueAt) - new Date(b.dueAt)));
  }

  function getLessonAccuracy(lessonId) {
    const rec = lessonMap[lessonId];
    if (!rec || !rec.attempts) return null;
    return Math.round((rec.correct / rec.attempts) * 100);
  }

  function getLessonMastery(lessonId, practiceTotal = 18) {
    const rec = lessonMap[lessonId];
    if (!rec || (!rec.attempts && !rec.passedAt && !rec.drillPassed)) {
      return { label: 'Not Started', cls: 'pill-muted' };
    }
    const dueBox1 = getDueSrsItems(lessonId).filter((x) => x.box === 1).length;
    const testPct = rec.testTotal ? Math.round((rec.bestTestScore / rec.testTotal) * 100) : 0;
    if (rec.passedAt && testPct >= 90 && rec.drillPassed && dueBox1 === 0) {
      return { label: '★ Mastered', cls: 'pill-master' };
    }
    if (rec.passedAt) {
      return { label: `Passed ${rec.bestTestScore}/${rec.testTotal} ✓`, cls: 'pill-ok' };
    }
    const solvedCount = Object.keys(rec.solvedIds || {}).length;
    if (practiceTotal > 0 && solvedCount >= Math.ceil(practiceTotal * 0.5)) {
      return { label: 'Practised', cls: 'pill-info' };
    }
    return { label: 'Learning', cls: 'pill-warn' };
  }

  function computeStreaks() {
    const activeDates = new Set(
      Object.values(dailyMap)
        .filter((d) => (d.solved || 0) > 0 || (d.drills || 0) > 0 || (d.tests || 0) > 0)
        .map((d) => d.date)
    );
    // Current streak: check today, or if today has 0 yet, check yesterday
    let current = 0;
    let offset = activeDates.has(todayKey(0)) ? 0 : -1;
    while (activeDates.has(todayKey(offset))) {
      current++;
      offset--;
    }
    // Best streak across recorded dates
    const sorted = Array.from(activeDates).sort();
    let best = current;
    let run = 0;
    let prevTime = null;
    for (const ds of sorted) {
      const [y, m, d] = ds.split('-').map(Number);
      const t = Date.UTC(y, m - 1, d);
      if (prevTime !== null && (t - prevTime) === 86400000) run++;
      else run = 1;
      if (run > best) best = run;
      prevTime = t;
    }
    return { current, best };
  }

  function getWeeklyStats() {
    const days = [];
    let solved = 0, correct = 0, attempts = 0, drills = 0, tests = 0;
    for (let i = -6; i <= 0; i++) {
      const dk = todayKey(i);
      const rec = dailyMap[dk] || { date: dk, solved: 0, correct: 0, attempts: 0, tests: 0, drills: 0 };
      days.push({ date: dk, label: dayLabel(dk), count: rec.solved + rec.drills });
      solved += rec.solved;
      correct += rec.correct;
      attempts += rec.attempts;
      drills += rec.drills;
      tests += rec.tests;
    }
    const accuracy = attempts > 0 ? Math.round((correct / attempts) * 100) : null;
    const maxCount = Math.max(1, ...days.map((d) => d.count));
    return { days, solved, accuracy, drills, tests, maxCount };
  }

  // ==================== UI & BOARD STATE ====================
  let manifest = null;
  const levelCache = {}; // levelId -> levelJson
  let expandedLevel = 2;
  let showWeeklyPanel = false;
  let globalReviewActive = false;

  let activeLessonMeta = null;
  let activeLessonData = null;
  let activeSubTab = 'explain';

  let cg = null;
  let cgMountEl = null;
  let chess = null;
  let replyTimer = null;
  let setupTimer = null;

  // Worked Examples state
  let weIndex = 0;
  let weStep = 0;

  // Graded Practice state
  let pracBand = 'easy';
  let pracIndex = 0;
  let pracPly = 0;
  let pracFeedback = null;
  let pracMissedThisPuzzle = false;

  // Mixed Review & Global SRS Runner state
  let revQueue = [];
  let revIndex = 0;
  let revPly = 0;
  let revCorrectCount = 0;
  let revDoneCount = 0;
  let revCurrentMissed = false;
  let revFeedback = null;

  // Test state
  let testActive = false;
  let testIndex = 0;
  let testPly = 0;
  let testResults = [];
  let testCurrentWrong = false;
  let testFinished = false;
  let testFeedback = null;

  // Coach Drill state
  let activeDrill = null; // { lessonId, title, goal, targetElo, minMoves, maxBlunders, fen }
  let drillPollTimer = null;

  function clearTimers() {
    if (replyTimer) { clearTimeout(replyTimer); replyTimer = null; }
    if (setupTimer) { clearTimeout(setupTimer); setupTimer = null; }
  }

  function destroyBoard() {
    clearTimers();
    if (cg && typeof cg.destroy === 'function') {
      try { cg.destroy(); } catch {}
    }
    cg = null;
    cgMountEl = null;
  }

  function mountBoard(fen, orientation, interactive, onUserMove, shapes = [], lastMove = undefined) {
    clearTimers();
    const wrap = document.getElementById('course-board-wrap');
    const mount = document.getElementById('course-board');
    if (!wrap || !mount) return;

    const p = getPrefs();
    wrap.className = `board-wrap board-${p.boardTheme} piece-${p.pieceSet}`;

    chess = new Chess(fen);
    const turnColor = chess.turn() === 'w' ? 'white' : 'black';
    const dests = interactive ? getDestsMap(chess) : new Map();

    const cfg = {
      fen,
      orientation: orientation || turnColor,
      turnColor,
      lastMove,
      check: chess.inCheck(),
      coordinates: true,
      animation: { enabled: p.perfMode !== 'light', duration: 180 },
      movable: {
        free: false,
        color: interactive ? turnColor : undefined,
        dests,
        showDests: true,
        events: {
          after: (orig, dest) => {
            if (onUserMove) onUserMove(orig, dest);
          },
        },
      },
      drawable: {
        enabled: true,
        autoShapes: shapes,
      },
    };

    if (cg && cgMountEl === mount) {
      cg.set(cfg);
    } else {
      destroyBoard();
      cg = Chessground(mount, cfg);
      cgMountEl = mount;
    }
  }

  // Supports both hand-written puzzles (no setupMove) and Lichess CC0 puzzles (preFen + setupMove)
  function mountPuzzlePosition(puzzle, ply, interactive, onUserMove) {
    const postBoard = new Chess(puzzle.fen);
    const orient = postBoard.turn() === 'w' ? 'white' : 'black';

    if (ply === 0 && puzzle.preFen && puzzle.setupMove) {
      // Show preFen briefly, then animate opponent's setupMove!
      mountBoard(puzzle.preFen, orient, false, null, []);
      setupTimer = setTimeout(() => {
        const from = puzzle.setupMove.slice(0, 2);
        const to = puzzle.setupMove.slice(2, 4);
        mountBoard(puzzle.fen, orient, interactive, onUserMove, [], [from, to]);
        playSound('move');
      }, 360);
      return;
    }

    const tmp = new Chess(puzzle.fen);
    let lastMv = puzzle.setupMove ? [puzzle.setupMove.slice(0, 2), puzzle.setupMove.slice(2, 4)] : undefined;
    for (let i = 0; i < ply; i++) {
      const uci = puzzle.moves[i];
      tmp.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
      lastMv = [uci.slice(0, 2), uci.slice(2, 4)];
    }
    mountBoard(tmp.fen(), orient, interactive, onUserMove, [], lastMv);
  }

  function arrowsToShapes(arrows = []) {
    return (arrows || []).map((a) => {
      if (typeof a === 'string' && a.length >= 4) {
        return { orig: a.slice(0, 2), dest: a.slice(2, 4), brush: 'green' };
      }
      if (Array.isArray(a) && a.length >= 2) {
        return { orig: a[0], dest: a[1], brush: a[2] || 'green' };
      }
      return null;
    }).filter(Boolean);
  }

  // ==================== DATA FETCHING ====================
  async function loadManifest() {
    root.innerHTML = `<div class="card course-loading-card" role="status" aria-live="polite"><div class="card-title"><span style="display:inline-flex;align-items:center;gap:8px;"><span class="rw-spinner" aria-hidden="true"></span>Loading Course…</span></div><div class="rw-skeleton sk-lg"></div><div class="rw-skeleton"></div><div class="rw-skeleton sk-sm"></div></div>`;
    try {
      const res = await fetch('./course/manifest.json', { cache: 'no-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status} loading course/manifest.json`);
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) throw new Error('Received HTML instead of JSON (check course/manifest.json path).');
      manifest = await res.json();
      renderRoadmap();
    } catch (err) {
      root.innerHTML = `
        <div class="card">
          <div class="card-title"><span>Course Not Loaded</span><span class="course-pill pill-warn">Batch 0B</span></div>
          <p class="muted" style="margin:0 0 10px;">Could not load <code>course/manifest.json</code>: ${escapeHtml(err.message)}</p>
          <div class="course-btn-row">
            <button id="btn-course-retry-manifest" class="btn btn-primary">Retry</button>
            <button id="btn-course-show-legacy" class="btn">Open Classic 10 Lessons</button>
          </div>
        </div>`;
      document.getElementById('btn-course-retry-manifest')?.addEventListener('click', loadManifest);
      document.getElementById('btn-course-show-legacy')?.addEventListener('click', () => {
        if (legacyWrap) legacyWrap.classList.remove('hidden');
        root.classList.add('hidden');
      });
    }
  }

  async function fetchLevelData(levelObj) {
    if (levelCache[levelObj.id]) return levelCache[levelObj.id];
    const res = await fetch(levelObj.dataFile, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status} loading ${levelObj.dataFile}`);
    const levelJson = await res.json();
    // Optional drop-in Lichess puzzle pack check
    if (levelObj.puzzleFile) {
      try {
        const pRes = await fetch(levelObj.puzzleFile, { cache: 'no-cache' });
        const pCt = (pRes.headers.get('content-type') || '').toLowerCase();
        if (pRes.ok && !pCt.includes('text/html')) {
          const pJson = await pRes.json();
          for (const [lid, plist] of Object.entries(pJson.lessons || {})) {
            if (levelJson.lessons?.[lid] && Array.isArray(plist) && plist.length) {
              const les = levelJson.lessons[lid];
              if (les.category === 'hybrid') {
                // Keep hand-made theory exercises AND append Lichess endgame puzzles
                const existing = les.gradedPractice?.puzzles || [];
                les.gradedPractice = {
                  source: 'hybrid-lichess-cc0',
                  replaceWith: levelObj.puzzleFile,
                  puzzles: [...existing, ...plist],
                };
              } else {
                les.gradedPractice = {
                  source: 'lichess-cc0',
                  replaceWith: levelObj.puzzleFile,
                  puzzles: plist,
                };
              }
            }
          }
        }
      } catch {}
    }
    levelCache[levelObj.id] = levelJson;
    return levelJson;
  }

  async function hydrateSrsPayloads(lesson) {
    const allPuzzles = [
      ...(lesson.gradedPractice?.puzzles || []),
      ...(lesson.test?.questions || []),
    ];
    for (const item of Object.values(srsMap)) {
      if (item.lessonId === lesson.id && !item.puzzle) {
        const found = allPuzzles.find((p) => p.id === item.puzzleId);
        if (found) {
          item.puzzle = clonePuzzlePayload(found);
          await store.put('srs', item);
        }
      }
    }
  }

  async function openLesson(levelObj, lessonMeta) {
    if (!lessonMeta.available) {
      showToast(`${lessonMeta.id} is coming in a later batch. Try L2.1 — Forks!`);
      return;
    }
    destroyBoard();
    globalReviewActive = false;
    root.innerHTML = `<div class="card course-loading-card" role="status" aria-live="polite"><div class="card-title"><span style="display:inline-flex;align-items:center;gap:8px;"><span class="rw-spinner" aria-hidden="true"></span>Loading ${escapeHtml(lessonMeta.id)}…</span></div><div class="rw-skeleton sk-lg"></div><div class="rw-skeleton"></div><div class="rw-skeleton sk-sm"></div></div>`;
    try {
      const levelJson = await fetchLevelData(levelObj);
      const lesson = levelJson.lessons?.[lessonMeta.id];
      if (!lesson) throw new Error(`Lesson ${lessonMeta.id} not found inside ${levelObj.dataFile}`);
      await hydrateSrsPayloads(lesson);

      activeLessonMeta = lessonMeta;
      activeLessonData = lesson;
      activeSubTab = 'explain';
      weIndex = 0; weStep = 0;
      pracBand = 'easy'; pracIndex = 0; pracPly = 0; pracFeedback = null; pracMissedThisPuzzle = false;
      revQueue = []; revIndex = 0; revPly = 0; revFeedback = null;
      testActive = false; testFinished = false; testFeedback = null;

      renderLessonView();
    } catch (err) {
      root.innerHTML = `
        <div class="card">
          <div class="card-title"><span>Could Not Load Lesson</span></div>
          <p class="muted" style="margin:0 0 10px;">${escapeHtml(err.message)}</p>
          <button id="btn-course-back-err" class="btn btn-primary">← Back to Course</button>
        </div>`;
      document.getElementById('btn-course-back-err')?.addEventListener('click', renderRoadmap);
    }
  }

  // ==================== COACH DRILL RUNNER & AUTO-GRADER ====================
  function clearCoachDrillBanner() {
    if (drillPollTimer) { clearInterval(drillPollTimer); drillPollTimer = null; }
    document.getElementById('course-coach-drill-banner')?.remove();
    activeDrill = null;
  }

  function startCoachDrill(lesson) {
    const drill = lesson.coachDrill;
    if (!drill) return;

    // 1. Set Coach Elo slider & notify CoachController
    const slider = document.getElementById('elo-slider');
    if (slider && drill.targetElo) {
      slider.value = String(drill.targetElo);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }

    // 2. Switch to Coach tab and load sparring FEN
    switchTab('coach');
    coach.startFromFen(drill.fen);

    // 3. Activate live drill banner
    clearCoachDrillBanner();
    activeDrill = {
      lessonId: lesson.id,
      title: `${lesson.id} — ${lesson.title}`,
      goal: drill.goal,
      targetElo: drill.targetElo || 950,
      minMoves: drill.minMoves || 6,
      maxBlunders: drill.maxBlunders ?? 1,
      fen: drill.fen,
      finished: false,
      gradeResult: null,
    };

    renderCoachDrillBanner();
    drillPollTimer = setInterval(() => {
      if (!activeDrill || activeDrill.finished) return;
      renderCoachDrillBanner();
    }, 1000);
    showToast(`Started ${lesson.id} Coach Drill (~${activeDrill.targetElo} Elo)!`);
  }

  function getCoachDrillLiveStats() {
    const recs = Array.isArray(coach.moveRecords) ? coach.moveRecords : [];
    const playerMoves = recs.filter((r) => r.label !== null);
    const blunders = playerMoves.filter((r) => r.label === 'blunder').length;
    const mistakes = playerMoves.filter((r) => r.label === 'mistake' || r.label === 'miss').length;
    const goodPlus = playerMoves.filter((r) => ['brilliant', 'great', 'best', 'excellent', 'good', 'book'].includes(r.label)).length;
    const checkmateWin = Boolean(coach.chess?.isCheckmate?.() && coach.chess.turn() !== (coach.playerColor === 'white' ? 'w' : 'b'));
    return { moves: playerMoves.length, blunders, mistakes, goodPlus, checkmateWin };
  }

  function renderCoachDrillBanner() {
    const coachTab = document.getElementById('tab-coach');
    if (!coachTab || !activeDrill) return;

    let banner = document.getElementById('course-coach-drill-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'course-coach-drill-banner';
      coachTab.prepend(banner);
    }

    const st = getCoachDrillLiveStats();
    banner.className = `coach-drill-banner ${activeDrill.finished ? 'is-done' : ''}`;

    if (activeDrill.finished && activeDrill.gradeResult) {
      const g = activeDrill.gradeResult;
      banner.innerHTML = `
        <div class="coach-drill-top">
          <strong>${g.passed ? '🎉 Coach Drill Passed!' : '📋 Drill Completed (Keep Practising)'} — ${escapeHtml(activeDrill.title)}</strong>
          <span class="course-pill ${g.passed ? 'pill-ok' : 'pill-warn'}">${g.moves} moves · ${g.blunders} blunders</span>
        </div>
        <div style="font-size:0.84rem;line-height:1.4;">${escapeHtml(g.summary)}</div>
        <div class="course-action-strip">
          <button id="btn-drill-return-course" class="btn btn-primary">← Return to Lesson</button>
          <button id="btn-drill-retry-coach" class="btn">↺ Retry Drill</button>
          <button id="btn-drill-dismiss" class="btn">Dismiss</button>
        </div>`;
      document.getElementById('btn-drill-return-course')?.addEventListener('click', () => {
        clearCoachDrillBanner();
        switchTab('lessons');
        if (activeLessonData) renderLessonView(); else renderRoadmap();
      });
      document.getElementById('btn-drill-retry-coach')?.addEventListener('click', () => {
        if (activeLessonData) startCoachDrill(activeLessonData);
      });
      document.getElementById('btn-drill-dismiss')?.addEventListener('click', clearCoachDrillBanner);
      return;
    }

    banner.innerHTML = `
      <div class="coach-drill-top">
        <strong>♟ Active Course Drill: ${escapeHtml(activeDrill.title)}</strong>
        <span class="course-pill pill-info">Target ~${activeDrill.targetElo} Elo</span>
      </div>
      <div style="font-size:0.83rem;line-height:1.4;">${escapeHtml(activeDrill.goal)}</div>
      <div class="course-stats-row">
        <span class="course-pill ${st.moves >= activeDrill.minMoves ? 'pill-ok' : 'pill-muted'}">Moves: ${st.moves} / ${activeDrill.minMoves}</span>
        <span class="course-pill ${st.blunders <= activeDrill.maxBlunders ? 'pill-ok' : 'pill-warn'}">Blunders: ${st.blunders} (max ${activeDrill.maxBlunders})</span>
        <span class="course-pill pill-muted">Solid+: ${st.goodPlus}</span>
      </div>
      <div class="course-action-strip">
        <button id="btn-drill-finish" class="btn btn-primary">✓ Finish & Grade Drill</button>
        <button id="btn-drill-cancel" class="btn">Cancel Drill</button>
      </div>`;

    document.getElementById('btn-drill-finish')?.addEventListener('click', async () => {
      const finalSt = getCoachDrillLiveStats();
      const passed = finalSt.checkmateWin || (finalSt.moves >= activeDrill.minMoves && finalSt.blunders <= activeDrill.maxBlunders);
      const summary = finalSt.checkmateWin
        ? `You checkmated Coach in ${finalSt.moves} moves! Drill mastered.`
        : passed
          ? `Solid sparring! ${finalSt.moves} moves played with only ${finalSt.blunders} blunder(s) and ${finalSt.goodPlus} solid+ moves.`
          : `Played ${finalSt.moves}/${activeDrill.minMoves} required moves with ${finalSt.blunders} blunder(s) (max allowed: ${activeDrill.maxBlunders}). Try again for a cleaner game!`;

      activeDrill.finished = true;
      activeDrill.gradeResult = { ...finalSt, passed, summary };
      if (drillPollTimer) { clearInterval(drillPollTimer); drillPollTimer = null; }

      const rec = ensureLessonRecord(activeDrill.lessonId);
      if (passed) rec.drillPassed = true;
      rec.drillBestMoves = Math.max(rec.drillBestMoves || 0, finalSt.moves);
      await store.put('lessons', rec);
      await recordDaily({ drills: 1 });
      renderCoachDrillBanner();
    });

    document.getElementById('btn-drill-cancel')?.addEventListener('click', clearCoachDrillBanner);
  }

  // ==================== ROADMAP VIEW ====================
  function categoryBadge(cat, isOpening, source) {
    if (isOpening) return `<span class="course-pill pill-ai">Opening · AI-written</span>`;
    const isLichess = source === 'lichess-cc0' || source === 'hybrid-lichess-cc0';
    if (isLichess && cat === 'lichess') return `<span class="course-pill pill-info">Lichess DB</span>`;
    if (isLichess && cat === 'hybrid') return `<span class="course-pill pill-info">Theory + Lichess</span>`;
    if (cat === 'hybrid') return `<span class="course-pill pill-muted">Theory + Hand-made</span>`;
    return `<span class="course-pill pill-muted">Hand-made</span>`;
  }

  function renderWeeklySummaryCard() {
    const wk = getWeeklyStats();
    const streaks = computeStreaks();
    const dueCount = getDueSrsItems().length;
    const passedCount = Object.values(lessonMap).filter((l) => l.passedAt).length;
    const drillsPassed = Object.values(lessonMap).filter((l) => l.drillPassed).length;

    return `
      <div class="card course-weekly-card">
        <div class="course-header-top">
          <span style="font-weight:700;">📊 7-Day Weekly Summary</span>
          <button id="btn-close-weekly" class="btn" style="min-height:32px;font-size:0.78rem;">Hide</button>
        </div>
        <div class="course-kpi-grid">
          <div class="course-kpi-box">
            <span class="course-kpi-val">${wk.solved}</span>
            <span class="course-kpi-lbl">Puzzles Solved (7d)</span>
          </div>
          <div class="course-kpi-box">
            <span class="course-kpi-val">${wk.accuracy !== null ? `${wk.accuracy}%` : '—'}</span>
            <span class="course-kpi-lbl">7-Day Accuracy</span>
          </div>
          <div class="course-kpi-box">
            <span class="course-kpi-val">🔥 ${streaks.current}d</span>
            <span class="course-kpi-lbl">Streak (Best: ${streaks.best}d)</span>
          </div>
          <div class="course-kpi-box">
            <span class="course-kpi-val">${passedCount} / ${drillsPassed}</span>
            <span class="course-kpi-lbl">Passed / Drills</span>
          </div>
        </div>
        <div class="course-week-bars" aria-label="7 day activity chart">
          ${wk.days.map((d) => {
            const hPct = d.count ? Math.max(14, Math.round((d.count / wk.maxCount) * 100)) : 0;
            return `
              <div class="course-week-col">
                <span class="course-week-count">${d.count || ''}</span>
                <div class="course-week-bar-wrap">
                  <div class="course-week-bar-fill" style="height:${hPct}%;"></div>
                </div>
                <span class="course-week-day">${d.label}</span>
              </div>`;
          }).join('')}
        </div>
        <div class="muted" style="font-size:0.78rem;">
          Due Leitner reviews right now: <strong>${dueCount}</strong> · Tests taken (7d): <strong>${wk.tests}</strong>
        </div>
      </div>`;
  }

  function renderRoadmap() {
    destroyBoard();
    globalReviewActive = false;
    activeLessonMeta = null;
    activeLessonData = null;

    const totalLessons = manifest.levels.reduce((acc, lv) => acc + lv.modules.reduce((a, m) => a + m.lessons.length, 0), 0);
    const passedCount = Object.values(lessonMap).filter((l) => l.passedAt).length;
    const dueItems = getDueSrsItems();
    const streaks = computeStreaks();
    const showMig = needsMigrationPrompt();

    const migrationHtml = !showMig ? '' : `
      <div class="card course-migration-card">
        <div class="course-header-top">
          <strong>🛡️ Safe Storage Upgrade Available (v1 → v2)</strong>
          <span class="course-pill pill-warn">Backup Recommended</span>
        </div>
        <p style="margin:0;font-size:0.84rem;line-height:1.45;">
          We found your Batch 0A progress. Export a safety backup JSON first, then upgrade to IndexedDB v2 for Leitner spaced repetition and Weekly Summaries.
        </p>
        <div class="course-action-strip">
          <button id="btn-mig-export" class="btn">⬇ Export Backup (.json)</button>
          <button id="btn-mig-run" class="btn btn-primary">Upgrade Safely to v2</button>
        </div>
      </div>`;

    const levelsHtml = manifest.levels.map((lv) => {
      const isOpen = expandedLevel === lv.id;
      const lvLessons = lv.modules.flatMap((m) => m.lessons);
      const lvPassed = lvLessons.filter((l) => lessonMap[l.id]?.passedAt).length;
      const hasAvailable = lvLessons.some((l) => l.available);

      const modulesHtml = !isOpen ? '' : `
        <div class="course-level-body">
          ${lv.modules.map((mod) => `
            <div>
              <div class="course-module-title">
                <span>${escapeHtml(mod.title)}</span>
                ${mod.type === 'openings' ? `<span class="course-pill pill-ai">Verify on Lichess Explorer</span>` : ''}
              </div>
              ${mod.type === 'openings' ? `
                <div class="course-notice notice-ai" style="margin-bottom:8px;">
                  🤖 Opening lines are AI-written and should be checked against the
                  <a href="https://lichess.org/analysis" target="_blank" rel="noopener noreferrer">Lichess Opening Explorer</a>.
                </div>` : ''}
              <div class="course-lesson-list">
                ${mod.lessons.map((les) => {
                  const mastery = getLessonMastery(les.id);
                  const acc = getLessonAccuracy(les.id);
                  const unlockedByPrereq = les.prerequisite && lessonMap[les.prerequisite]?.passedAt;
                  const statusPill = lessonMap[les.id]?.passedAt || lessonMap[les.id]?.attempts
                    ? `<span class="course-pill ${mastery.cls}">${mastery.label}</span>`
                    : les.available
                      ? `<span class="course-pill pill-ok">Ready ▶</span>`
                      : unlockedByPrereq
                        ? `<span class="course-pill pill-warn">Unlocked (Coming Soon)</span>`
                        : `<span class="course-pill pill-muted">Coming Soon</span>`;

                  const stCls = lessonMap[les.id]?.passedAt ? 'st-done' : lessonMap[les.id]?.attempts ? 'st-prog' : les.available ? 'st-ready' : '';
                  const stSvg = lessonMap[les.id]?.passedAt
                    ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>'
                    : lessonMap[les.id]?.attempts
                      ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>'
                      : les.available
                        ? '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>'
                        : '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

                  return `
                    <div class="course-lesson-row ${les.available ? 'is-available' : 'is-disabled'}" data-level-id="${lv.id}" data-lesson-id="${escapeHtml(les.id)}" tabindex="${les.available ? '0' : '-1'}" role="button" aria-label="${escapeHtml(les.id)} ${escapeHtml(les.title)}">
                      <span class="lesson-status-icon ${stCls}" aria-hidden="true">${stSvg}</span>
                      <div class="course-lesson-meta">
                        <div class="course-lesson-name">${escapeHtml(les.id)} · ${escapeHtml(les.title)}</div>
                        <div class="course-lesson-concept">${escapeHtml(les.concept)}</div>
                        <div class="course-lesson-tags">
                          ${categoryBadge(les.category, les.isOpening, les.source || les.gradedPractice?.source)}
                          ${les.lichessThemes?.length ? `<span class="course-pill pill-muted">${escapeHtml(les.lichessThemes.join(', '))}</span>` : ''}
                          ${acc !== null ? `<span class="course-pill pill-muted">Acc: ${acc}%</span>` : ''}
                          ${statusPill}
                        </div>
                      </div>
                    </div>`;
                }).join('')}
              </div>
            </div>
          `).join('')}
        </div>`;

      const lvPct = lvLessons.length ? Math.round((lvPassed / lvLessons.length) * 100) : 0;
      return `
        <div class="course-level-card ${isOpen ? 'is-open' : ''}">
          <button class="course-level-btn" data-toggle-level="${lv.id}" aria-expanded="${isOpen}">
            <div class="course-level-main">
              <div class="course-level-head">
                <span class="course-level-title">Level ${lv.id} · ${escapeHtml(lv.title.replace(/^Level \d+:\s*/, ''))}</span>
                <span class="course-level-elo">Elo ${escapeHtml(lv.band)}</span>
              </div>
              <div class="course-level-prog-row">
                <div class="course-level-bar" aria-hidden="true"><div class="course-level-bar-fill" style="width:${lvPct}%;"></div></div>
                <span class="course-level-sub">${lvPassed}/${lvLessons.length} done</span>
              </div>
            </div>
            <svg class="course-level-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>
          </button>
          ${modulesHtml}
        </div>`;
    }).join('');

    root.innerHTML = `
      <div class="course-shell">
        ${migrationHtml}
        <div class="card course-header-card">
          <div class="course-header-top">
            <div>
              <div style="font-weight:700;font-size:1.05rem;">${escapeHtml(manifest.title)}</div>
              <div class="muted" style="font-size:0.82rem;margin-top:2px;">7 Levels · 21 Modules · ${totalLessons} Lessons</div>
            </div>
            <button id="btn-open-sample-l21" class="btn btn-primary">▶ Continue Course</button>
          </div>
          <div class="course-summary-strip" aria-label="Course progress summary">
            <div class="course-summary-tile">
              <span class="course-summary-val">${passedCount}/${totalLessons}</span>
              <span class="course-summary-lbl">Completed</span>
            </div>
            <div class="course-summary-tile">
              <span class="course-summary-val">${streaks.current}d</span>
              <span class="course-summary-lbl">Streak</span>
            </div>
            <div class="course-summary-tile">
              <span class="course-summary-val">${dueItems.length}</span>
              <span class="course-summary-lbl">Due Review</span>
            </div>
          </div>
          <div class="course-action-strip">
            <button id="btn-global-srs" class="btn ${dueItems.length ? 'btn-primary' : ''}">🔁 Due Reviews (${dueItems.length})</button>
            <button id="btn-toggle-weekly" class="btn">📊 Weekly Summary</button>
            <button id="btn-course-export" class="btn">⬇ Backup</button>
            <label class="btn" style="cursor:pointer;">
              ⬆ Import
              <input type="file" id="input-course-import" accept=".json" style="display:none;" />
            </label>
          </div>
        </div>
        ${showWeeklyPanel ? renderWeeklySummaryCard() : ''}
        ${levelsHtml}
        <div class="course-legacy-toggle">
          <button id="btn-toggle-legacy-lessons" class="btn" style="font-size:0.78rem;">Show Classic 10 Lessons</button>
        </div>
      </div>`;

    document.getElementById('btn-mig-export')?.addEventListener('click', exportFullBackupJson);
    document.getElementById('btn-mig-run')?.addEventListener('click', runSafeMigrationV2);
    document.getElementById('btn-course-export')?.addEventListener('click', exportFullBackupJson);
    document.getElementById('input-course-import')?.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (f) importCourseBackupFile(f);
    });
    document.getElementById('btn-toggle-weekly')?.addEventListener('click', () => {
      showWeeklyPanel = !showWeeklyPanel;
      renderRoadmap();
    });
    document.getElementById('btn-close-weekly')?.addEventListener('click', () => {
      showWeeklyPanel = false;
      renderRoadmap();
    });
    document.getElementById('btn-global-srs')?.addEventListener('click', startGlobalSrsReview);

    document.getElementById('btn-open-sample-l21')?.addEventListener('click', () => {
      const lv2 = manifest.levels.find((l) => l.id === 2);
      const l21 = lv2?.modules.flatMap((m) => m.lessons).find((l) => l.id === 'L2.1');
      if (lv2 && l21) openLesson(lv2, l21);
    });

    document.getElementById('btn-toggle-legacy-lessons')?.addEventListener('click', () => {
      if (!legacyWrap) return;
      const hidden = legacyWrap.classList.toggle('hidden');
      const btn = document.getElementById('btn-toggle-legacy-lessons');
      if (btn) btn.textContent = hidden ? 'Show Classic 10 Lessons' : 'Hide Classic 10 Lessons';
    });

    root.querySelectorAll('[data-toggle-level]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.toggleLevel);
        expandedLevel = expandedLevel === id ? null : id;
        renderRoadmap();
      });
    });

    root.querySelectorAll('.course-lesson-row').forEach((row) => {
      row.addEventListener('click', () => {
        const lvId = Number(row.dataset.levelId);
        const lesId = row.dataset.lessonId;
        const lv = manifest.levels.find((l) => l.id === lvId);
        const les = lv?.modules.flatMap((m) => m.lessons).find((l) => l.id === lesId);
        if (lv && les) openLesson(lv, les);
      });
    });
  }

  // ==================== GLOBAL LEITNER DUE REVIEWS ====================
  async function startGlobalSrsReview() {
    const due = getDueSrsItems().filter((x) => x.puzzle && x.puzzle.fen);
    if (!due.length) {
      showToast('No due reviews right now! Miss a puzzle in Practice to test the Leitner queue.');
      return;
    }
    globalReviewActive = true;
    revQueue = due.map((x) => ({ lessonId: x.lessonId, box: x.box, puzzle: x.puzzle }));
    revIndex = 0;
    revPly = 0;
    revCorrectCount = 0;
    revDoneCount = 0;
    revCurrentMissed = false;
    revFeedback = null;
    renderGlobalSrsView();
  }

  function renderGlobalSrsView() {
    destroyBoard();
    if (revIndex >= revQueue.length) {
      root.innerHTML = `
        <div class="course-shell">
          <div class="card" style="display:flex;flex-direction:column;gap:10px;">
            <div class="course-header-top">
              <strong>🎉 Leitner Review Complete!</strong>
              <span class="course-pill pill-ok">${revCorrectCount} / ${revQueue.length} first-try</span>
            </div>
            <p class="muted" style="margin:0;font-size:0.86rem;">Solved items were promoted to higher Leitner boxes (+2d / +5d / +12d / +30d). Any missed items stay in Box 1 for tomorrow.</p>
            <button id="btn-srs-home" class="btn btn-primary" style="min-height:42px;">← Back to Course Roadmap</button>
          </div>
        </div>`;
      document.getElementById('btn-srs-home')?.addEventListener('click', renderRoadmap);
      return;
    }

    const entry = revQueue[revIndex];
    const puzzle = entry.puzzle;
    const isSolved = revPly >= puzzle.moves.length;
    const tmp = new Chess(puzzle.fen);
    const turnLabel = tmp.turn() === 'w' ? 'White to move' : 'Black to move';

    root.innerHTML = `
      <div class="course-shell">
        <div class="card">
          <div class="course-header-top" style="margin-bottom:6px;">
            <button id="btn-srs-back" class="btn" style="min-height:36px;">← Course</button>
            <span class="course-pill pill-warn">Leitner Box ${entry.box}</span>
          </div>
          <div class="course-header-top">
            <strong>Due Review ${revIndex + 1} / ${revQueue.length} · ${escapeHtml(entry.lessonId)} (${escapeHtml(puzzle.id)})</strong>
            <span class="muted" style="font-size:0.82rem;">${turnLabel}</span>
          </div>
        </div>
        <div class="board-stage">
          <div class="board-wrap" id="course-board-wrap">
            <div id="course-board" class="board-mount"></div>
          </div>
        </div>
        ${revFeedback ? `<div role="status" aria-live="polite" class="course-feedback ${revFeedback.kind === 'ok' ? 'fb-ok' : revFeedback.kind === 'bad' ? 'fb-bad' : ''}">${escapeHtml(revFeedback.text)}</div>` : ''}
        <div class="course-btn-row">
          <button id="btn-srs-hint" class="btn">💡 Hint</button>
          <button id="btn-srs-next" class="btn btn-primary">${isSolved ? 'Next Due ▶' : 'Skip ▶'}</button>
        </div>
      </div>`;

    document.getElementById('btn-srs-back')?.addEventListener('click', renderRoadmap);
    document.getElementById('btn-srs-hint')?.addEventListener('click', () => {
      const nextUci = puzzle.moves[revPly];
      revFeedback = { kind: 'info', text: `Hint: ${puzzle.hint || puzzle.explain || `Look at ${nextUci?.slice(0, 2)}.`}` };
      renderGlobalSrsView();
      if (nextUci && cg) cg.set({ drawable: { autoShapes: [{ orig: nextUci.slice(0, 2), brush: 'yellow' }] } });
    });
    document.getElementById('btn-srs-next')?.addEventListener('click', () => {
      revIndex++;
      revPly = 0;
      revCurrentMissed = false;
      revFeedback = null;
      renderGlobalSrsView();
    });

    const orient = tmp.turn() === 'w' ? 'white' : 'black';
    mountPuzzlePosition(puzzle, revPly, !isSolved, (orig, dest) => {
      handlePuzzleMove(puzzle, revPly, orig, dest, {
        orientation: orient,
        onProgress: (newPly, ready) => {
          revPly = newPly;
          if (ready) { revFeedback = { kind: 'info', text: 'Good move — finish the sequence!' }; renderGlobalSrsView(); }
        },
        onSolved: async () => {
          revPly = puzzle.moves.length;
          if (!revCurrentMissed) revCorrectCount++;
          revDoneCount++;
          await recordPuzzleOutcome(entry.lessonId, puzzle, !revCurrentMissed);
          const nextBox = Math.min(5, entry.box + (revCurrentMissed ? 0 : 1));
          revFeedback = { kind: 'ok', text: `✓ ${revCurrentMissed ? 'Solved (stays in Box 1)' : `Promoted to Box ${nextBox} (+${LEITNER_DAYS[nextBox]}d)`}! ${puzzle.explain}` };
          renderGlobalSrsView();
        },
        onWrong: async () => {
          revCurrentMissed = true;
          await recordPuzzleOutcome(entry.lessonId, puzzle, false);
          revFeedback = { kind: 'bad', text: 'Not quite — reset to Box 1. Try again or tap Hint.' };
          renderGlobalSrsView();
        },
      });
    });
  }

  // ==================== LESSON VIEW ====================
  function renderLessonView() {
    destroyBoard();
    const les = activeLessonData;
    const pracList = les.gradedPractice?.puzzles || [];
    const mastery = getLessonMastery(les.id, pracList.length);
    const acc = getLessonAccuracy(les.id);
    const dueCount = getDueSrsItems(les.id).length;

    const subTabs = [
      { id: 'explain', label: 'Learn' },
      { id: 'examples', label: `Examples (${les.workedExamples.length})` },
      { id: 'practice', label: `Practice (${pracList.length})` },
      { id: 'review', label: `Review${dueCount ? ` (${dueCount})` : ''}` },
      { id: 'test', label: `Test (${les.test.questions.length})` },
      { id: 'drill', label: 'Coach Drill' },
    ];

    root.innerHTML = `
      <div class="course-shell">
        <div class="card" style="display:flex;flex-direction:column;gap:8px;">
          <div class="course-header-top">
            <button id="btn-course-back" class="btn" style="min-height:36px;">← Course</button>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <span class="course-pill ${mastery.cls}">${mastery.label}</span>
              ${acc !== null ? `<span class="course-pill pill-muted">Acc: ${acc}%</span>` : ''}
              <span class="course-pill pill-ai">🤖 AI-written, review me</span>
            </div>
          </div>
          <div>
            <div style="font-weight:700;font-size:1.05rem;">${escapeHtml(les.id)} — ${escapeHtml(les.title)}</div>
            ${les.subtitle ? `<div class="muted" style="font-size:0.83rem;margin-top:2px;">${escapeHtml(les.subtitle)}</div>` : ''}
          </div>
          ${les.isOpening ? `
            <div class="course-notice notice-ai">
              🤖 Opening lines are AI-written and should be checked against the
              <a href="https://lichess.org/analysis" target="_blank" rel="noopener noreferrer">Lichess Opening Explorer</a>.
            </div>` : ''}
          <div class="course-subtabs" role="tablist" aria-label="Lesson sections">
            ${subTabs.map((t) => `<button class="course-subtab ${activeSubTab === t.id ? 'active' : ''}" role="tab" aria-selected="${activeSubTab === t.id}" data-subtab="${t.id}">${escapeHtml(t.label)}</button>`).join('')}
          </div>
        </div>
        <div id="course-stage"></div>
      </div>`;

    document.getElementById('btn-course-back')?.addEventListener('click', renderRoadmap);
    root.querySelectorAll('[data-subtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeSubTab = btn.dataset.subtab;
        if (activeSubTab === 'review') buildMixedReviewSet();
        renderLessonView();
      });
    });

    if (activeSubTab === 'explain') renderExplainTab();
    else if (activeSubTab === 'examples') renderExamplesTab();
    else if (activeSubTab === 'practice') renderPracticeTab();
    else if (activeSubTab === 'review') renderMixedReviewTab();
    else if (activeSubTab === 'test') renderTestTab();
    else if (activeSubTab === 'drill') renderDrillTab();
  }

  // --- 1. EXPLAIN ---
  function renderExplainTab() {
    const stage = document.getElementById('course-stage');
    const ex = activeLessonData.explanation;
    stage.innerHTML = `
      <div class="card" style="display:flex;flex-direction:column;gap:10px;">
        <div class="course-header-top">
          <span style="font-weight:700;">Core Concept</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${ex.aiWritten ? `<span class="course-pill pill-ai">🤖 AI-written, review me</span>` : ''}
            ${ex.engineVerified === false ? `<span class="course-pill pill-warn">⚠️ Unverified by engine</span>` : ''}
          </div>
        </div>
        <p style="margin:0;font-size:0.92rem;line-height:1.5;">${escapeHtml(ex.summary)}</p>
        <ul class="course-explain-list">
          ${ex.keyPoints.map((pt) => `<li>${escapeHtml(pt)}</li>`).join('')}
        </ul>
        <div style="margin-top:6px;">
          <button id="btn-go-examples" class="btn btn-primary" style="width:100%;min-height:44px;">Next: ${activeLessonData.workedExamples.length} Guided Worked Examples ▶</button>
        </div>
      </div>`;
    document.getElementById('btn-go-examples')?.addEventListener('click', () => {
      activeSubTab = 'examples';
      renderLessonView();
    });
  }

  // --- 2. WORKED EXAMPLES ---
  function renderExamplesTab() {
    const stage = document.getElementById('course-stage');
    const examples = activeLessonData.workedExamples;
    const item = examples[weIndex];
    const totalSteps = item.moves.length;

    const tmp = new Chess(item.fen);
    const orient = tmp.turn() === 'w' ? 'white' : 'black';
    for (let i = 0; i < weStep; i++) {
      const uci = item.moves[i];
      tmp.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] || undefined });
    }
    const showArrows = weStep === 0 ? arrowsToShapes(item.arrows) : [];

    stage.innerHTML = `
      <div class="two-col">
        <div class="col-stack">
          <div class="card">
            <div class="course-header-top" style="margin-bottom:6px;">
              <span style="font-weight:700;font-size:0.95rem;">${escapeHtml(item.title)}</span>
              <span class="course-pill pill-muted">${weIndex + 1} / ${examples.length}</span>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px;">
              ${item.aiWritten ? `<span class="course-pill pill-ai">🤖 AI-written, review me</span>` : ''}
              ${item.engineVerified === false ? `<span class="course-pill pill-warn">⚠️ Unverified by engine</span>` : ''}
            </div>
            <p style="margin:0;font-size:0.87rem;line-height:1.45;">${escapeHtml(item.caption)}</p>
          </div>
          <div class="board-stage">
            <div class="board-wrap" id="course-board-wrap">
              <div id="course-board" class="board-mount"></div>
            </div>
          </div>
          <div class="course-btn-row cols-4">
            <button id="btn-we-reset" class="btn">↺ Start</button>
            <button id="btn-we-step" class="btn btn-primary">${weStep < totalSteps ? `Step (${weStep}/${totalSteps}) ▶` : 'Replay ↺'}</button>
            <button id="btn-we-prev" class="btn" ${weIndex === 0 ? 'disabled' : ''}>◀ Prev</button>
            <button id="btn-we-next" class="btn">${weIndex < examples.length - 1 ? 'Next Ex ▶' : 'To Practice ▶'}</button>
          </div>
        </div>
      </div>`;

    mountBoard(tmp.fen(), orient, false, null, showArrows);

    document.getElementById('btn-we-reset')?.addEventListener('click', () => { weStep = 0; renderExamplesTab(); });
    document.getElementById('btn-we-step')?.addEventListener('click', () => {
      weStep = weStep < totalSteps ? weStep + 1 : 0;
      playSound('move');
      renderExamplesTab();
    });
    document.getElementById('btn-we-prev')?.addEventListener('click', () => {
      if (weIndex > 0) { weIndex--; weStep = 0; renderExamplesTab(); }
    });
    document.getElementById('btn-we-next')?.addEventListener('click', () => {
      if (weIndex < examples.length - 1) { weIndex++; weStep = 0; renderExamplesTab(); }
      else { activeSubTab = 'practice'; renderLessonView(); }
    });
  }

  // --- HELPER: HANDLE PUZZLE MOVE ---
  async function handlePuzzleMove(puzzle, currentPly, orig, dest, callbacks) {
    const expectedUci = puzzle.moves[currentPly];
    let promo = undefined;
    const movingPiece = chess.get(orig);
    if (movingPiece?.type === 'p' && (dest[1] === '8' || dest[1] === '1')) {
      promo = await askPromotion(chess.turn(), getPrefs().pieceSet);
    }

    const playedUci = `${orig}${dest}${promo || ''}`;
    const isAltFirst = currentPly === 0 && Array.isArray(puzzle.altMoves) && puzzle.altMoves.includes(playedUci);
    if (isAltFirst) {
      const mv = chess.move({ from: orig, to: dest, promotion: promo });
      playSound(mv?.captured ? 'capture' : 'move');
      await callbacks.onSolved({ altMove: true, playedUci });
      return;
    }
    if (playedUci === expectedUci) {
      const mv = chess.move({ from: orig, to: dest, promotion: promo });
      playSound(mv?.captured ? 'capture' : 'move');
      const nextPly = currentPly + 1;

      if (nextPly >= puzzle.moves.length) {
        await callbacks.onSolved();
        return;
      }

      callbacks.onProgress(nextPly, false);
      mountBoard(chess.fen(), callbacks.orientation, false, null, [], [orig, dest]);
      replyTimer = setTimeout(async () => {
        const oppUci = puzzle.moves[nextPly];
        const oppMv = chess.move({ from: oppUci.slice(0, 2), to: oppUci.slice(2, 4), promotion: oppUci[4] || undefined });
        playSound(oppMv?.captured ? 'capture' : 'move');
        const afterOppPly = nextPly + 1;
        if (afterOppPly >= puzzle.moves.length) {
          await callbacks.onSolved();
        } else {
          callbacks.onProgress(afterOppPly, true);
        }
      }, 360);
    } else {
      playSound('illegal');
      await callbacks.onWrong(playedUci, expectedUci);
    }
  }

  // --- 3. GRADED PRACTICE ---
  function renderPracticeTab() {
    const stage = document.getElementById('course-stage');
    const allPuzzles = activeLessonData.gradedPractice?.puzzles || [];
    const byBand = (b) => allPuzzles.filter((p) => p.band === b);
    const bandPuzzles = byBand(pracBand);
    if (!bandPuzzles.length) {
      stage.innerHTML = `<div class="card"><p class="muted" style="margin:0;">No puzzles in this band.</p></div>`;
      return;
    }
    if (pracIndex >= bandPuzzles.length) pracIndex = 0;
    const puzzle = bandPuzzles[pracIndex];
    const rec = ensureLessonRecord(activeLessonData.id);
    const isSolved = pracPly >= puzzle.moves.length;

    const postBoard = new Chess(puzzle.fen);
    const orient = postBoard.turn() === 'w' ? 'white' : 'black';
    const turnLabel = postBoard.turn() === 'w' ? 'White to move' : 'Black to move';
    const bandSolvedCount = (b) => byBand(b).filter((p) => rec.solvedIds?.[p.id]).length;

    stage.innerHTML = `
      <div class="two-col">
        <div class="col-stack">
          ${(activeLessonData.gradedPractice?.source === 'lichess-cc0' || activeLessonData.gradedPractice?.source === 'hybrid-lichess-cc0') ? `
            <div class="course-notice notice-ok">
              ✓ <strong>Lichess CC0 Pack Active:</strong> Loaded verified puzzles from <code>${escapeHtml(activeLessonData.gradedPractice.replaceWith || '')}</code>.
            </div>` : `
            <div class="course-notice">
              📝 <strong>Hand-written puzzles</strong>${activeLessonData.puzzlePackNotice ? `: ${escapeHtml(activeLessonData.puzzlePackNotice)}` : ''}
            </div>`}
          <div class="course-band-row">
            <button class="course-band-btn ${pracBand === 'easy' ? 'active' : ''}" data-band="easy">Easy (${bandSolvedCount('easy')}/${byBand('easy').length})</button>
            <button class="course-band-btn ${pracBand === 'medium' ? 'active' : ''}" data-band="medium">Medium (${bandSolvedCount('medium')}/${byBand('medium').length})</button>
            <button class="course-band-btn ${pracBand === 'hard' ? 'active' : ''}" data-band="hard">Hard (${bandSolvedCount('hard')}/${byBand('hard').length})</button>
          </div>
          <div class="card">
            <div class="course-header-top">
              <span style="font-weight:700;">${escapeHtml(puzzle.id)} · ${turnLabel}</span>
              <span class="course-pill pill-muted">${pracIndex + 1} / ${bandPuzzles.length} · ~${puzzle.rating}</span>
            </div>
          </div>
          <div class="board-stage">
            <div class="board-wrap" id="course-board-wrap">
              <div id="course-board" class="board-mount"></div>
            </div>
          </div>
          ${pracFeedback ? `<div role="status" aria-live="polite" class="course-feedback ${pracFeedback.kind === 'ok' ? 'fb-ok' : pracFeedback.kind === 'bad' ? 'fb-bad' : ''}">${escapeHtml(pracFeedback.text)}</div>` : ''}
          <div class="course-btn-row cols-4">
            <button id="btn-pr-hint" class="btn">💡 Hint</button>
            <button id="btn-pr-sol" class="btn">👁 Solution</button>
            <button id="btn-pr-retry" class="btn">↺ Retry</button>
            <button id="btn-pr-next" class="btn btn-primary">Next ▶</button>
          </div>
        </div>
      </div>`;

    mountPuzzlePosition(puzzle, pracPly, !isSolved, (orig, dest) => {
      handlePuzzleMove(puzzle, pracPly, orig, dest, {
        orientation: orient,
        onProgress: (newPly, readyForUser) => {
          pracPly = newPly;
          if (readyForUser) {
            pracFeedback = { kind: 'info', text: 'Good move! Keep going — finish the sequence!' };
            renderPracticeTab();
          }
        },
        onSolved: async (info) => {
          pracPly = puzzle.moves.length;
          await recordPuzzleOutcome(activeLessonData.id, puzzle, !pracMissedThisPuzzle);
          const mainSan = puzzle.san ? puzzle.san.join(' ') : puzzle.moves.join(' ');
          pracFeedback = { kind: 'ok', text: info?.altMove ? `✓ Bhi jeet raha hai! Main line yeh thi: ${mainSan} — ${puzzle.explain}` : `✓ Correct! ${puzzle.explain}` };
          renderPracticeTab();
        },
        onWrong: async () => {
          pracMissedThisPuzzle = true;
          await recordPuzzleOutcome(activeLessonData.id, puzzle, false);
          pracFeedback = { kind: 'bad', text: 'Not the best move — added to Leitner Box 1 for spaced repetition. Try again or tap Hint.' };
          renderPracticeTab();
        },
      });
    });

    stage.querySelectorAll('[data-band]').forEach((btn) => {
      btn.addEventListener('click', () => {
        pracBand = btn.dataset.band;
        pracIndex = 0; pracPly = 0; pracMissedThisPuzzle = false; pracFeedback = null;
        renderPracticeTab();
      });
    });

    document.getElementById('btn-pr-hint')?.addEventListener('click', () => {
      const nextUci = puzzle.moves[pracPly];
      pracFeedback = { kind: 'info', text: `Hint: ${puzzle.hint || puzzle.explain || `Look at the piece on ${nextUci?.slice(0, 2)}.`}` };
      renderPracticeTab();
      if (nextUci && cg) cg.set({ drawable: { autoShapes: [{ orig: nextUci.slice(0, 2), brush: 'yellow' }] } });
    });

    document.getElementById('btn-pr-sol')?.addEventListener('click', async () => {
      const nextUci = puzzle.moves[pracPly];
      pracMissedThisPuzzle = true;
      await recordPuzzleOutcome(activeLessonData.id, puzzle, false);
      pracFeedback = { kind: 'info', text: `Solution: ${puzzle.san ? puzzle.san.join(' ') : puzzle.moves.join(' ')} — ${puzzle.explain}` };
      renderPracticeTab();
      if (nextUci && cg) cg.set({ drawable: { autoShapes: [{ orig: nextUci.slice(0, 2), dest: nextUci.slice(2, 4), brush: 'green' }] } });
    });

    document.getElementById('btn-pr-retry')?.addEventListener('click', () => {
      pracPly = 0; pracFeedback = null; renderPracticeTab();
    });

    document.getElementById('btn-pr-next')?.addEventListener('click', () => {
      pracIndex = (pracIndex + 1) % bandPuzzles.length;
      pracPly = 0; pracMissedThisPuzzle = false; pracFeedback = null;
      renderPracticeTab();
    });
  }

  // --- 4. MIXED REVIEW (8-PUZZLE SRS + EARLIER LESSONS SET) ---
  function buildMixedReviewSet() {
    const queue = [];
    const seen = new Set();

    // 1. Up to 4 due Leitner SRS items (prioritizing current & earlier lessons)
    for (const s of getDueSrsItems()) {
      if (!s.puzzle?.fen || seen.has(s.puzzleId)) continue;
      queue.push({ lessonId: s.lessonId, box: s.box, tag: `SRS Box ${s.box}`, puzzle: s.puzzle });
      seen.add(s.puzzleId);
      if (queue.length >= 4) break;
    }

    // 2. Pull puzzles from cached earlier lessons (when multiple batches are loaded)
    const earlierPool = [];
    for (const lvJson of Object.values(levelCache)) {
      for (const [lid, lObj] of Object.entries(lvJson.lessons || {})) {
        if (lid === activeLessonData.id) continue;
        for (const p of (lObj.gradedPractice?.puzzles || [])) {
          if (!seen.has(p.id)) earlierPool.push({ lessonId: lid, box: null, tag: `From ${lid}`, puzzle: p });
        }
      }
    }
    earlierPool.sort(() => Math.random() - 0.5);
    for (const item of earlierPool) {
      if (queue.length >= 8) break;
      queue.push(item);
      seen.add(item.puzzle.id);
    }

    // 3. Fill remaining slots up to 8 from current lesson's practice pool (shuffled)
    const curPool = [...(activeLessonData.gradedPractice?.puzzles || [])].sort(() => Math.random() - 0.5);
    for (const p of curPool) {
      if (queue.length >= 8) break;
      if (seen.has(p.id)) continue;
      queue.push({ lessonId: activeLessonData.id, box: null, tag: 'Mixed Drill', puzzle: p });
      seen.add(p.id);
    }

    revQueue = queue;
    revIndex = 0;
    revPly = 0;
    revCorrectCount = 0;
    revDoneCount = 0;
    revCurrentMissed = false;
    revFeedback = null;
  }

  function renderMixedReviewTab() {
    const stage = document.getElementById('course-stage');
    if (!revQueue.length) buildMixedReviewSet();

    if (revIndex >= revQueue.length) {
      const pct = revQueue.length ? Math.round((revCorrectCount / revQueue.length) * 100) : 0;
      stage.innerHTML = `
        <div class="card" style="display:flex;flex-direction:column;gap:10px;">
          <div class="course-header-top">
            <span style="font-weight:700;">✅ Mixed Review Complete!</span>
            <span class="course-pill pill-ok">${revCorrectCount} / ${revQueue.length} (${pct}%)</span>
          </div>
          <p class="muted" style="margin:0;font-size:0.86rem;">Your Leitner boxes and 7-day accuracy have been updated. Ready for the 10-question Lesson Test?</p>
          <div class="course-btn-row">
            <button id="btn-mr-again" class="btn">↺ New 8-Puzzle Mix</button>
            <button id="btn-mr-test" class="btn btn-primary">Go to Lesson Test ▶</button>
          </div>
        </div>`;
      document.getElementById('btn-mr-again')?.addEventListener('click', () => { buildMixedReviewSet(); renderMixedReviewTab(); });
      document.getElementById('btn-mr-test')?.addEventListener('click', () => { activeSubTab = 'test'; renderLessonView(); });
      return;
    }

    const entry = revQueue[revIndex];
    const puzzle = entry.puzzle;
    const isSolved = revPly >= puzzle.moves.length;
    const postBoard = new Chess(puzzle.fen);
    const orient = postBoard.turn() === 'w' ? 'white' : 'black';
    const turnLabel = postBoard.turn() === 'w' ? 'White to move' : 'Black to move';

    stage.innerHTML = `
      <div class="two-col">
        <div class="col-stack">
          <div class="card">
            <div class="course-header-top">
              <span style="font-weight:700;">Mixed Review ${revIndex + 1} / ${revQueue.length} · ${turnLabel}</span>
              <span class="course-pill ${entry.box ? 'pill-warn' : 'pill-info'}">${escapeHtml(entry.tag)}</span>
            </div>
          </div>
          <div class="board-stage">
            <div class="board-wrap" id="course-board-wrap">
              <div id="course-board" class="board-mount"></div>
            </div>
          </div>
          ${revFeedback ? `<div role="status" aria-live="polite" class="course-feedback ${revFeedback.kind === 'ok' ? 'fb-ok' : revFeedback.kind === 'bad' ? 'fb-bad' : ''}">${escapeHtml(revFeedback.text)}</div>` : ''}
          <div class="course-btn-row">
            <button id="btn-mr-hint" class="btn">💡 Hint</button>
            <button id="btn-mr-next" class="btn btn-primary">${isSolved ? 'Next ▶' : 'Skip ▶'}</button>
          </div>
        </div>
      </div>`;

    mountPuzzlePosition(puzzle, revPly, !isSolved, (orig, dest) => {
      handlePuzzleMove(puzzle, revPly, orig, dest, {
        orientation: orient,
        onProgress: (newPly, ready) => {
          revPly = newPly;
          if (ready) { revFeedback = { kind: 'info', text: 'Good move — finish the tactic!' }; renderMixedReviewTab(); }
        },
        onSolved: async (info) => {
          revPly = puzzle.moves.length;
          if (!revCurrentMissed) revCorrectCount++;
          revDoneCount++;
          await recordPuzzleOutcome(entry.lessonId, puzzle, !revCurrentMissed);
          const mainSan = puzzle.san ? puzzle.san.join(' ') : puzzle.moves.join(' ');
          revFeedback = { kind: 'ok', text: info?.altMove ? `✓ Bhi jeet raha hai! Main line yeh thi: ${mainSan} — ${puzzle.explain}` : `✓ Correct! ${puzzle.explain}` };
          renderMixedReviewTab();
        },
        onWrong: async () => {
          revCurrentMissed = true;
          await recordPuzzleOutcome(entry.lessonId, puzzle, false);
          revFeedback = { kind: 'bad', text: 'Missed — added to Leitner Box 1. Try again or tap Hint.' };
          renderMixedReviewTab();
        },
      });
    });

    document.getElementById('btn-mr-hint')?.addEventListener('click', () => {
      const nextUci = puzzle.moves[revPly];
      revFeedback = { kind: 'info', text: `Hint: ${puzzle.hint || puzzle.explain || `Look at ${nextUci?.slice(0, 2)}.`}` };
      renderMixedReviewTab();
      if (nextUci && cg) cg.set({ drawable: { autoShapes: [{ orig: nextUci.slice(0, 2), brush: 'yellow' }] } });
    });

    document.getElementById('btn-mr-next')?.addEventListener('click', () => {
      revIndex++; revPly = 0; revCurrentMissed = false; revFeedback = null;
      renderMixedReviewTab();
    });
  }

  // --- 5. LESSON TEST (10 QUESTIONS, 80% PASS GATE) ---
  function renderTestTab() {
    const stage = document.getElementById('course-stage');
    const questions = activeLessonData.test.questions;
    const passPct = activeLessonData.test.passPercent || 80;
    const rec = ensureLessonRecord(activeLessonData.id);

    if (!testActive && !testFinished) {
      stage.innerHTML = `
        <div class="card" style="display:flex;flex-direction:column;gap:10px;">
          <div class="course-header-top">
            <span style="font-weight:700;">Lesson Test — ${questions.length} Questions</span>
            <span class="course-pill ${rec.passedAt ? 'pill-ok' : 'pill-warn'}">${rec.passedAt ? `Best: ${rec.bestTestScore}/${rec.testTotal} ✓` : `Need ${passPct}% (${Math.ceil(questions.length * passPct / 100)}/${questions.length})`}</span>
          </div>
          <p class="muted" style="margin:0;font-size:0.86rem;line-height:1.45;">
            Solve ${questions.length} fresh puzzles with no hints. Score at least <strong>${passPct}%</strong> on your first try per question to pass <strong>${escapeHtml(activeLessonData.id)}</strong> and unlock the next lesson. Missed questions go into your Leitner Box 1 queue automatically.
          </p>
          <button id="btn-start-test" class="btn btn-primary" style="min-height:44px;">Start 10-Question Test ▶</button>
        </div>`;
      document.getElementById('btn-start-test')?.addEventListener('click', () => {
        testActive = true; testFinished = false; testIndex = 0; testPly = 0;
        testResults = []; testCurrentWrong = false; testFeedback = null;
        renderTestTab();
      });
      return;
    }

    if (testFinished) {
      const score = testResults.filter(Boolean).length;
      const pct = Math.round((score / questions.length) * 100);
      const didPass = pct >= passPct;

      stage.innerHTML = `
        <div class="card" style="display:flex;flex-direction:column;gap:10px;">
          <div class="course-header-top">
            <span style="font-weight:700;font-size:1.05rem;">${didPass ? '🎉 Lesson Passed!' : 'Keep Practising'}</span>
            <span class="course-pill ${didPass ? 'pill-ok' : 'pill-warn'}">${score} / ${questions.length} (${pct}%)</span>
          </div>
          <p style="margin:0;font-size:0.88rem;line-height:1.45;">
            ${didPass
              ? `Great work! You cleared the ${passPct}% gate on ${escapeHtml(activeLessonData.id)}. The next lesson is unlocked in your roadmap.`
              : `You need at least ${passPct}% (${Math.ceil(questions.length * passPct / 100)}/${questions.length}) to unlock the next lesson. Any missed puzzles were added to your Leitner Review queue!`}
          </p>
          <div class="course-btn-row">
            <button id="btn-retake-test" class="btn">↺ Retake Test</button>
            <button id="btn-test-done" class="btn btn-primary">${didPass ? 'Go to Coach Drill ▶' : 'Review Missed Puzzles'}</button>
          </div>
        </div>`;
      document.getElementById('btn-retake-test')?.addEventListener('click', () => {
        testActive = true; testFinished = false; testIndex = 0; testPly = 0;
        testResults = []; testCurrentWrong = false; testFeedback = null;
        renderTestTab();
      });
      document.getElementById('btn-test-done')?.addEventListener('click', () => {
        activeSubTab = didPass ? 'drill' : 'review';
        if (activeSubTab === 'review') buildMixedReviewSet();
        renderLessonView();
      });
      return;
    }

    const q = questions[testIndex];
    const postBoard = new Chess(q.fen);
    const orient = postBoard.turn() === 'w' ? 'white' : 'black';
    const qDone = testResults.length > testIndex;
    const scoreSoFar = testResults.filter(Boolean).length;
    const turnLabel = postBoard.turn() === 'w' ? 'White to move' : 'Black to move';

    stage.innerHTML = `
      <div class="two-col">
        <div class="col-stack">
          <div class="card course-test-score">
            <span>Question ${testIndex + 1} / ${questions.length} · ${turnLabel}</span>
            <span class="course-pill pill-info">Score: ${scoreSoFar} / ${testResults.length}</span>
          </div>
          <div class="board-stage">
            <div class="board-wrap" id="course-board-wrap">
              <div id="course-board" class="board-mount"></div>
            </div>
          </div>
          ${testFeedback ? `<div role="status" aria-live="polite" class="course-feedback ${testFeedback.kind === 'ok' ? 'fb-ok' : 'fb-bad'}">${escapeHtml(testFeedback.text)}</div>` : ''}
          ${qDone ? `<button id="btn-test-next" class="btn btn-primary" style="width:100%;min-height:44px;">${testIndex + 1 < questions.length ? 'Next Question ▶' : 'See Final Score ▶'}</button>` : ''}
        </div>
      </div>`;

    mountPuzzlePosition(q, testPly, !qDone, (orig, dest) => {
      handlePuzzleMove(q, testPly, orig, dest, {
        orientation: orient,
        onProgress: (newPly, ready) => {
          testPly = newPly;
          if (ready) { testFeedback = { kind: 'info', text: 'Good! Finish the tactic.' }; renderTestTab(); }
        },
        onSolved: async (info) => {
          testPly = q.moves.length;
          testResults[testIndex] = !testCurrentWrong;
          await recordPuzzleOutcome(activeLessonData.id, q, !testCurrentWrong);
          const mainSan = q.san ? q.san.join(' ') : q.moves.join(' ');
          testFeedback = { kind: 'ok', text: info?.altMove ? `✓ Bhi jeet raha hai! Main line yeh thi: ${mainSan} — ${q.explain}` : `✓ Correct! ${q.explain}` };
          renderTestTab();
        },
        onWrong: async () => {
          testCurrentWrong = true;
          testResults[testIndex] = false;
          await recordPuzzleOutcome(activeLessonData.id, q, false);
          testFeedback = { kind: 'bad', text: `✗ Missed (saved to Box 1). Solution: ${q.san ? q.san.join(' ') : q.moves.join(' ')} — ${q.explain}` };
          renderTestTab();
          const exp = q.moves[testPly];
          if (exp && cg) cg.set({ drawable: { autoShapes: [{ orig: exp.slice(0, 2), dest: exp.slice(2, 4), brush: 'green' }] } });
        },
      });
    });

    document.getElementById('btn-test-next')?.addEventListener('click', async () => {
      if (testIndex + 1 < questions.length) {
        testIndex++; testPly = 0; testCurrentWrong = false; testFeedback = null;
        renderTestTab();
      } else {
        const score = testResults.filter(Boolean).length;
        const pct = Math.round((score / questions.length) * 100);
        const recUpdate = ensureLessonRecord(activeLessonData.id);
        recUpdate.bestTestScore = Math.max(recUpdate.bestTestScore || 0, score);
        recUpdate.testTotal = questions.length;
        if (pct >= passPct) recUpdate.passedAt = recUpdate.passedAt || new Date().toISOString();
        await store.put('lessons', recUpdate);
        await recordDaily({ tests: 1 });
        testActive = false;
        testFinished = true;
        renderTestTab();
      }
    });
  }

  // --- 6. COACH DRILL ---
  function renderDrillTab() {
    const stage = document.getElementById('course-stage');
    const drill = activeLessonData.coachDrill;
    const rec = ensureLessonRecord(activeLessonData.id);
    const minMoves = drill.minMoves || 6;
    const maxBlunders = drill.maxBlunders ?? 1;

    stage.innerHTML = `
      <div class="card" style="display:flex;flex-direction:column;gap:10px;">
        <div class="course-header-top">
          <span style="font-weight:700;">Play with Coach Drill</span>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <span class="course-pill pill-info">Target: ~${drill.targetElo} Elo</span>
            ${rec.drillPassed ? `<span class="course-pill pill-ok">Drill Passed ✓</span>` : `<span class="course-pill pill-muted">Not Passed Yet</span>`}
          </div>
        </div>
        <p style="margin:0;font-size:0.9rem;line-height:1.45;"><strong>Goal:</strong> ${escapeHtml(drill.goal)}</p>
        <div class="course-notice notice-ok">
          <strong>Pass Criteria:</strong> Play at least <strong>${minMoves} moves</strong> against Stockfish (~${drill.targetElo} Elo) with <strong>≤ ${maxBlunders} blunder</strong> (or checkmate Coach). A live grading banner will appear at the top of the Coach tab.
        </div>
        <button id="btn-launch-drill" class="btn btn-primary" style="min-height:44px;">♟ Start Graded Drill in Coach</button>
      </div>`;

    document.getElementById('btn-launch-drill')?.addEventListener('click', () => startCoachDrill(activeLessonData));
  }

  await loadManifest();
}
