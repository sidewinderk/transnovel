'use strict';

// Every piece of novel text is written with textContent, never as markup.

const MESSAGES = {
  ko: {
    library: '서재',
    emptyLibraryTitle: '작품 없음',
    emptyLibrary: '데스크톱 앱에서 작품을 먼저 열어 주세요.',
    translatedCount: (count) => `번역 ${count}화`,
    newCount: (count) => `새 화 ${count}`,
    resume: (number) => `이어 읽기 · ${number}화`,
    emptyChaptersTitle: '화 목록 없음',
    emptyChapters: '이 작품의 화 목록을 아직 불러온 적이 없습니다.',
    translated: '번역됨',
    isNew: '새 화',
    loading: '불러오는 중…',
    opening: '화를 여는 중',
    openingDetail: '미번역 화는 Mac에서 번역합니다.',
    untranslated: '미번역',
    untranslatedDetail: 'Mac에서 번역하는 중입니다.',
    translatedPercent: (percent) => `번역 ${percent}%`,
    readNow: '바로 보기',
    translating: (percent) => `번역 중 · ${percent}%`,
    continueReading: (title, number) => `이어 읽기 · ${title} ${number}화`,
    readingStatus: (number, percent) => `${number}화 · ${percent}%`,
    elapsed: (seconds) => `${seconds}초`,
    failed: '불러오지 못했습니다.',
    retry: '다시 시도',
    prev: '이전 화',
    next: '다음 화',
    chapters: '목록',
    showOriginal: '원문 함께 보기',
    displayOptions: '보기 설정',
    smallerText: '글자 작게',
    largerText: '글자 크게',
    glyph: '가',
    chapterLabel: (number) => `${number}화`,
    errors: {
      unsupported_url: '지원하지 않는 주소입니다.',
      busy: '진행 중인 번역이 많습니다. 잠시 후 다시 시도해 주세요.',
      source_failed: '원문을 가져오지 못했습니다.',
      translation_failed: '번역에 실패했습니다. Mac 앱의 번역 설정을 확인해 주세요.',
      storage_failed: '번역 결과를 저장하지 못했습니다.',
      timed_out: '번역이 제한 시간 안에 끝나지 않았습니다.',
      cancelled: '번역이 취소되었습니다.',
      internal: '요청을 처리하지 못했습니다.',
    },
  },
  en: {
    library: 'Library',
    emptyLibraryTitle: 'No Works',
    emptyLibrary: 'Open a work in the desktop app first.',
    translatedCount: (count) => `${count} translated`,
    newCount: (count) => `${count} new`,
    resume: (number) => `Continue · Ch. ${number}`,
    emptyChaptersTitle: 'No Chapters',
    emptyChapters: 'The chapter list of this work has not been loaded yet.',
    translated: 'Translated',
    isNew: 'New',
    loading: 'Loading…',
    opening: 'Opening the Chapter',
    openingDetail: 'An untranslated chapter is translated on the Mac.',
    untranslated: 'Not Translated',
    untranslatedDetail: 'The Mac is translating this chapter.',
    translatedPercent: (percent) => `${percent}% translated`,
    readNow: 'Read Now',
    translating: (percent) => `Translating · ${percent}%`,
    continueReading: (title, number) => `Continue · ${title} Ch. ${number}`,
    readingStatus: (number, percent) => `Ch. ${number} · ${percent}%`,
    elapsed: (seconds) => `${seconds}s`,
    failed: 'Could not load.',
    retry: 'Retry',
    prev: 'Previous',
    next: 'Next',
    chapters: 'Chapters',
    showOriginal: 'Show Original',
    displayOptions: 'Display Options',
    smallerText: 'Smaller Text',
    largerText: 'Larger Text',
    glyph: 'A',
    chapterLabel: (number) => `Ch. ${number}`,
    errors: {
      unsupported_url: 'This address is not supported.',
      busy: 'Too many translations are in progress. Try again in a moment.',
      source_failed: 'Could not fetch the original text.',
      translation_failed: 'Translation failed. Check the translation settings in the Mac app.',
      storage_failed: 'Could not save the translation.',
      timed_out: 'The translation did not finish within the time limit.',
      cancelled: 'The translation was cancelled.',
      internal: 'The request could not be processed.',
    },
  },
};

const SITE_LABELS = {
  syosetu: 'ncode.syosetu.com',
  nocturne: 'novel18.syosetu.com',
  hameln: 'syosetu.org',
  kakuyomu: 'kakuyomu.jp',
};

// Relative to the 17 px body size: 15, 17, 19, 21, 23, 26, and 30 px.
const FONT_STEPS = [0.882, 1, 1.118, 1.235, 1.353, 1.529, 1.765];
const DEFAULT_FONT_STEP = 2;
// A tap in the left or right part of the screen turns a page; the middle shows or
// hides the bars.
const TAP_ZONE = 0.3;
// A page turn keeps a few lines of the last screen in view.
const PAGE_STEP = 0.88;
const PROGRESS_INTERVAL_MS = 1500;
const POSITION_SAVE_DELAY_MS = 400;
// Space, in px, between the bar and the paragraph that a saved place is restored to.
const PLACE_GAP = 8;
// The library is read again this often, this many times, while titles are translated.
const TITLE_RETRY_MS = 5000;
const TITLE_RETRIES = 6;
// A work whose title did not arrive is asked for again after this time.
const TITLE_ASK_AGAIN_MS = 10 * 60 * 1000;
// A chapter request that lost its connection is sent again this often. The Mac keeps
// translating meanwhile, and a phone drops a long request when it is locked.
const RECONNECT_MS = 2000;
const RECONNECTS = 5;

// Every screen is drawn after a request, so the browser cannot restore its scrolling.
// Left on, it would scroll a chapter that is about to be replaced.
history.scrollRestoration = 'manual';

// Replaced by the desktop app's UI language before the first screen is drawn.
let t = MESSAGES.ko;
const view = document.getElementById('view');
const bar = document.getElementById('bar');
const barBack = document.getElementById('bar-back');
const barTitle = document.getElementById('bar-title');
const optionsButton = document.getElementById('reader-options');
const optionsPanel = document.getElementById('options-panel');
const originalToggle = document.getElementById('toggle-original');
const fontSmaller = document.getElementById('font-smaller');
const fontLarger = document.getElementById('font-larger');
const themeColor = document.getElementById('theme-color');
const toolbar = document.getElementById('toolbar');
const toolbarPrev = document.getElementById('toolbar-prev');
const toolbarNext = document.getElementById('toolbar-next');
const toolbarStatus = document.getElementById('toolbar-status');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// Incremented on every navigation so a slow response cannot overwrite a newer screen.
let generation = 0;
let openingTimer = null;
let headingObserver = null;
let observedHeading = null;
// The chapter list most recently shown or read from, for Back while a chapter loads.
let lastNovelHash = null;
// Titles seen in the library, so the other screens can show a work's title.
const novelTitles = new Map();
// When this page last asked the Mac to translate the title of each work.
const titlesAskedAt = new Map();
// The chapter on screen: `{ chapter, shown, complete, resumeAt }`. `shown` counts the
// body paragraphs drawn so far, and `complete` is false while the translation still
// runs. `resumeAt` is the saved place while its paragraph is not drawn yet, else null.
// Null on every other screen and while a chapter loads.
let reading = null;
let positionTimer = null;

const storage = {
  get(key, fallback) {
    try {
      const value = localStorage.getItem(key);
      return value === null ? fallback : JSON.parse(value);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Private browsing can refuse storage; reading still works without it.
    }
  },
};

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
};

// Marks source text as Japanese, for the right glyph forms and screen reader voice.
const ja = (node) => {
  node.lang = 'ja';
  return node;
};

const sleep = (ms) => new Promise((resolve) => {
  setTimeout(resolve, ms);
});

const novelKey = (site, novelId) => `${site}:${novelId}`;
const novelHash = (site, novelId) => `#/novel/${encodeURIComponent(site)}/${encodeURIComponent(novelId)}`;
const readHash = (url) => `#/read/${encodeURIComponent(url)}`;

const api = async (path, body) => {
  const response = await fetch(path, body === undefined
    ? { headers: { Accept: 'application/json' } }
    : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
      });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    // The server sends a code and fixed text only; it never sends internal error detail.
    const known = payload && Object.hasOwn(t.errors, payload.code) ? t.errors[payload.code] : null;
    const error = new Error(known || (payload && payload.error) || `HTTP ${response.status}`);
    // Only an answer of the server has a status. A lost connection has none.
    error.status = response.status;
    throw error;
  }
  return payload;
};

const applyFontStep = (step) => {
  const clamped = Math.min(Math.max(step, 0), FONT_STEPS.length - 1);
  document.documentElement.style.setProperty('--reading-size', `${FONT_STEPS[clamped]}rem`);
  fontSmaller.setAttribute('aria-disabled', String(clamped === 0));
  fontLarger.setAttribute('aria-disabled', String(clamped === FONT_STEPS.length - 1));
  storage.set('fontStep', clamped);
  return clamped;
};

const isChromeHidden = () => document.body.classList.contains('chrome-hidden');

// The paragraph at the top of the visible text. The place in a chapter is kept as a
// paragraph, so it survives another text size, device width, or original toggle.
const firstVisibleParagraph = () => {
  const top = isChromeHidden() ? 0 : bar.offsetHeight;
  let index = 0;
  for (const node of view.querySelectorAll('.paragraph')) {
    index = Number(node.dataset.index);
    if (node.getBoundingClientRect().bottom > top) break;
  }
  return index;
};

const scrollToParagraph = (index) => {
  const node = index > 0 ? view.querySelector(`.paragraph[data-index="${index}"]`) : null;
  if (node === null) {
    window.scrollTo(0, 0);
    return;
  }
  window.scrollTo(0, node.getBoundingClientRect().top + window.scrollY - bar.offsetHeight - PLACE_GAP);
};

// Runs a change that moves the text, and puts the same paragraph back at the top.
const keepingPlace = (change) => {
  const index = reading === null ? 0 : firstVisibleParagraph();
  change();
  if (reading !== null) scrollToParagraph(index);
};

let fontStep = applyFontStep(storage.get('fontStep', DEFAULT_FONT_STEP));
fontSmaller.addEventListener('click', () => {
  keepingPlace(() => {
    fontStep = applyFontStep(fontStep - 1);
  });
});
fontLarger.addEventListener('click', () => {
  keepingPlace(() => {
    fontStep = applyFontStep(fontStep + 1);
  });
});

let showOriginal = storage.get('showOriginal', false) === true;

const setOptionsOpen = (open) => {
  optionsPanel.hidden = !open;
  optionsButton.setAttribute('aria-expanded', String(open));
};
optionsButton.addEventListener('click', () => setOptionsOpen(optionsPanel.hidden));
// True for the tap that closed the display options or ended a text selection, so it
// does nothing else.
let tapClosedOptions = false;
let tapEndedSelection = false;
// `pointerdown`, because Safari on iOS sends no `click` for a tap on plain content.
document.addEventListener('pointerdown', (event) => {
  tapClosedOptions = false;
  // By the time of the click, the browser has already cleared the selection.
  tapEndedSelection = !getSelection().isCollapsed;
  if (!optionsPanel.contains(event.target) && !optionsButton.contains(event.target)) {
    tapClosedOptions = !optionsPanel.hidden;
    setOptionsOpen(false);
  }
});

// The bars can only be hidden while a chapter is on screen.
const setChromeHidden = (hidden) => {
  document.body.classList.toggle('chrome-hidden', hidden && reading !== null);
  if (hidden) setOptionsOpen(false);
};
// A hidden bar keeps its controls in the focus order. Focus brings the bars back.
bar.addEventListener('focusin', () => setChromeHidden(false));
toolbar.addEventListener('focusin', () => setChromeHidden(false));

const turnPage = (direction) => {
  const end = document.documentElement.scrollHeight - window.innerHeight;
  if (direction > 0 ? window.scrollY >= end - 1 : window.scrollY <= 0) {
    // No page is left in this direction. The bars hold the way to the neighbor chapter.
    setChromeHidden(false);
    return;
  }
  // The step is measured on the text that is readable now. Going forward, the text
  // under the toolbar has not been read; going back, neither has the text under the
  // bar. The bars are hidden after the turn, so only the strip over the status bar
  // area (`body::before`) still covers text then.
  const strip = parseFloat(getComputedStyle(document.body, '::before').height) || 0;
  const shown = !isChromeHidden();
  const readable = direction > 0
    ? window.innerHeight - (shown ? toolbar.offsetHeight : 0) - strip
    : window.innerHeight - (shown ? bar.offsetHeight : strip);
  setChromeHidden(true);
  window.scrollBy({
    top: direction * readable * PAGE_STEP,
    behavior: reducedMotion.matches ? 'auto' : 'smooth',
  });
};

document.addEventListener('click', (event) => {
  if (reading === null || tapClosedOptions || tapEndedSelection) return;
  if (event.target.closest('a, button, [role="link"], .bar, .toolbar')) return;
  // Nor is the end of a drag that selected text a command.
  if (!getSelection().isCollapsed) return;
  const position = event.clientX / window.innerWidth;
  if (position < TAP_ZONE) turnPage(-1);
  else if (position > 1 - TAP_ZONE) turnPage(1);
  else setChromeHidden(!isChromeHidden());
});

// How far the reader is through the chapter, in percent. While the translation runs,
// the text on screen is only the translated part of the chapter.
const readPercent = () => {
  const end = document.documentElement.scrollHeight - window.innerHeight;
  const scrolled = end <= 0 ? 1 : Math.min(Math.max(window.scrollY / end, 0), 1);
  const total = reading.chapter.paragraphs.length;
  const available = reading.complete || total === 0 ? 1 : reading.shown / total;
  return Math.round(scrolled * available * 100);
};

const syncToolbar = () => {
  if (reading === null) return;
  const status = t.readingStatus(reading.chapter.chapterNumber, readPercent());
  if (toolbarStatus.textContent !== status) toolbarStatus.textContent = status;
};

const savePosition = () => {
  if (reading === null) return;
  // The saved place is further on than the text drawn so far, and the reader has not
  // started to read from the top. It stays.
  if (reading.resumeAt !== null && window.scrollY <= 0) return;
  reading.resumeAt = null;
  const { chapter } = reading;
  const lastRead = storage.get('lastRead', {});
  lastRead[novelKey(chapter.site, chapter.novelId)] = {
    url: chapter.url,
    chapterNumber: chapter.chapterNumber,
    novelTitle: chapter.novelTitle,
    paragraph: firstVisibleParagraph(),
    at: Date.now(),
  };
  storage.set('lastRead', lastRead);
};
// The page can be closed without warning on a phone, so the place is also saved
// whenever the page goes to the background.
window.addEventListener('pagehide', savePosition);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') savePosition();
});
// Safari on iOS applies `:active` styles only when a touch listener exists.
document.addEventListener('touchstart', () => {}, { passive: true });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !optionsPanel.hidden) {
    setOptionsOpen(false);
    optionsButton.focus();
  }
});

// The scroll edge effect is only needed once content is under the bar.
window.addEventListener('scroll', () => {
  bar.classList.toggle('bar-scrolled', window.scrollY > 0);
  if (reading === null) return;
  syncToolbar();
  clearTimeout(positionTimer);
  positionTimer = setTimeout(savePosition, POSITION_SAVE_DELAY_MS);
}, { passive: true });

// Keeps the browser chrome in the color of the page behind the bar.
const syncThemeColor = () => {
  themeColor.content = getComputedStyle(document.body).backgroundColor;
};
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeColor);

// Sets the bar for a screen: where Back leads, and whether the display options apply.
const setBar = ({ screen, back = null, options = false }) => {
  document.body.dataset.screen = screen;
  barBack.hidden = back === null;
  if (back !== null) {
    barBack.href = back.href;
    barBack.setAttribute('aria-label', back.label);
  }
  optionsButton.hidden = !options;
  setOptionsOpen(false);
  syncThemeColor();
};

const setToolbarLink = (link, url) => {
  if (url) {
    link.href = readHash(url);
    link.removeAttribute('role');
    link.removeAttribute('aria-disabled');
  } else {
    link.removeAttribute('href');
    link.setAttribute('role', 'link');
    link.setAttribute('aria-disabled', 'true');
  }
};

const stopOpeningTimer = () => {
  if (openingTimer !== null) {
    clearInterval(openingTimer);
    openingTimer = null;
  }
};

// The bar repeats the screen's heading once that heading has scrolled under it.
const observeHeading = () => {
  if (headingObserver !== null) headingObserver.disconnect();
  headingObserver = null;
  if (observedHeading === null) return;
  headingObserver = new IntersectionObserver(([entry]) => {
    bar.classList.toggle('bar-title-visible', !entry.isIntersecting);
  }, { rootMargin: `-${bar.offsetHeight}px 0px 0px 0px` });
  headingObserver.observe(observedHeading);
};
// The bar height includes the top safe area, which changes when the device rotates.
window.addEventListener('resize', observeHeading);

// Draws a screen. A chapter is set as `reading` by its caller afterwards.
const show = (...nodes) => {
  stopOpeningTimer();
  // The place is not measured here. The screen that is about to be replaced may be
  // laid out for the next one already, and the place was saved when scrolling stopped.
  clearTimeout(positionTimer);
  reading = null;
  toolbar.hidden = true;
  setChromeHidden(false);
  bar.classList.remove('bar-title-visible');
  view.replaceChildren(...nodes);
  observedHeading = view.querySelector('h1');
  barTitle.textContent = observedHeading ? observedHeading.textContent : '';
  barTitle.lang = observedHeading ? observedHeading.lang : '';
  observeHeading();
};

// Only the message is a live region. A counter next to it would otherwise make a
// screen reader repeat the message every second.
const notice = (title, text, busy = false) => {
  const box = el('div', 'notice');
  if (busy) box.append(el('div', 'spinner'));
  const message = el('div', 'notice-message');
  if (busy) message.setAttribute('role', 'status');
  if (title) message.append(el('p', 'notice-title', title));
  if (text) message.append(el('p', 'notice-text', text));
  box.append(message);
  return box;
};

const showError = (error, retry) => {
  const box = notice(t.failed, error.message || String(error));
  box.querySelector('.notice-text').classList.add('notice-error');
  const button = el('button', 'button button-tinted', t.retry);
  button.type = 'button';
  button.addEventListener('click', retry);
  box.append(button);
  show(box);
};

// Reads the library and remembers the work titles for the other screens.
const fetchLibrary = async () => {
  const novels = await api('/api/library');
  for (const novel of novels) {
    novelTitles.set(novelKey(novel.site, novel.novelId), {
      title: novel.title,
      translatedTitle: novel.translatedTitle || null,
    });
  }
  return novels;
};

// A work's title as an element: the translation when there is one, else the source.
const titleNode = (tag, className, key, fallback) => {
  const known = novelTitles.get(key);
  if (known && known.translatedTitle) return el(tag, className, known.translatedTitle);
  const title = (known && known.title) || fallback;
  return title ? ja(el(tag, className, title)) : null;
};

const libraryList = (novels) => {
  const list = el('ul', 'list');
  for (const novel of novels) {
    const link = el('a', 'row');
    link.href = novelHash(novel.site, novel.novelId);
    const main = el('span', 'row-main');
    main.append(titleNode('span', 'row-title', novelKey(novel.site, novel.novelId), novel.title));
    if (novel.translatedTitle) main.append(ja(el('span', 'row-original', novel.title)));
    main.append(el('span', 'row-meta', [
      SITE_LABELS[novel.site] || novel.site,
      novel.author,
      t.translatedCount(novel.translatedChapterCount),
    ].filter(Boolean).join(' · ')));
    link.append(main);
    if (novel.newEpisodeCount > 0) {
      link.append(el('span', 'badge badge-new', t.newCount(novel.newEpisodeCount)));
    }
    const item = el('li');
    item.append(link);
    list.append(item);
  }
  return list;
};

// The chapter most recently read on this device, over every work.
const latestRead = () => Object.entries(storage.get('lastRead', {}))
  .filter(([, last]) => last && last.url)
  .sort(([, a], [, b]) => (b.at || 0) - (a.at || 0))[0];

const renderLibrary = async () => {
  const current = ++generation;
  setBar({ screen: 'library' });
  show(notice(null, t.loading, true));
  let novels;
  try {
    novels = await fetchLibrary();
  } catch (error) {
    if (current === generation) showError(error, renderLibrary);
    return;
  }
  if (current !== generation) return;
  const heading = el('h1', 'large-title', t.library);
  if (novels.length === 0) {
    show(heading, notice(t.emptyLibraryTitle, t.emptyLibrary));
    return;
  }
  // The work titles change when their translations arrive, so these two are redrawn.
  const draw = () => {
    const nodes = [];
    const latest = latestRead();
    if (latest) {
      const [key, last] = latest;
      const known = novelTitles.get(key);
      const title = (known && (known.translatedTitle || known.title)) || last.novelTitle || '';
      const resume = el('a', 'resume button button-filled', t.continueReading(title, last.chapterNumber));
      resume.href = readHash(last.url);
      nodes.push(resume);
    }
    nodes.push(libraryList(novels));
    return nodes;
  };
  // A work without a stored title is listed under its ID, which the Mac does not translate.
  const missingTitles = () => novels
    .filter((novel) => !novel.translatedTitle && novel.title !== novel.novelId)
    .map((novel) => novelKey(novel.site, novel.novelId));
  let drawn = draw();
  show(heading, ...drawn);

  // The Mac translates a title only when it is asked to. A work is not asked for again
  // for a while: a title that fails must not cost a request on every visit. The
  // library is then read again a few times. The rows are replaced only when a title
  // arrived, so that a row which is being pressed or has the focus is left alone.
  for (let attempt = 0; attempt < TITLE_RETRIES; attempt += 1) {
    const missing = missingTitles();
    if (missing.length === 0) return;
    const now = Date.now();
    if (missing.some((key) => now - (titlesAskedAt.get(key) || 0) > TITLE_ASK_AGAIN_MS)) {
      for (const key of missing) titlesAskedAt.set(key, now);
      api('/api/library/titles', {}).catch(() => {});
    }
    await sleep(TITLE_RETRY_MS);
    if (current !== generation) return;
    try {
      novels = await fetchLibrary();
    } catch {
      return;
    }
    if (current !== generation) return;
    if (missingTitles().length !== missing.length) {
      for (const node of drawn) node.remove();
      drawn = draw();
      heading.after(...drawn);
    }
  }
};

const renderNovel = async (site, novelId) => {
  const current = ++generation;
  lastNovelHash = novelHash(site, novelId);
  setBar({ screen: 'novel', back: { href: '#/', label: t.library } });
  show(notice(null, t.loading, true));
  const key = novelKey(site, novelId);
  const last = storage.get('lastRead', {})[key];
  let chapters;
  try {
    [chapters] = await Promise.all([
      api(`/api/novels/${encodeURIComponent(site)}/${encodeURIComponent(novelId)}/chapters`),
      // The title is unknown when this screen is opened directly. The list still
      // renders without it, so a failure here is ignored.
      novelTitles.has(key) ? null : fetchLibrary().catch(() => {}),
    ]);
  } catch (error) {
    if (current === generation) showError(error, () => renderNovel(site, novelId));
    return;
  }
  if (current !== generation) return;
  const nodes = [
    titleNode('h1', 'large-title', key, last && last.novelTitle) || el('h1', 'large-title', t.chapters),
  ];
  if (last && last.url) {
    const resume = el('a', 'resume button button-filled', t.resume(last.chapterNumber));
    resume.href = readHash(last.url);
    nodes.push(resume);
  }
  if (chapters.length === 0) {
    nodes.push(notice(t.emptyChaptersTitle, t.emptyChapters));
    show(...nodes);
    return;
  }
  const list = el('ul', 'list');
  for (const chapter of chapters) {
    const link = el('a', chapter.isViewed ? 'row row-viewed' : 'row');
    link.href = readHash(chapter.url);
    const main = el('span', 'row-main');
    main.append(chapter.title
      ? ja(el('span', 'row-title', chapter.title))
      : el('span', 'row-title', t.chapterLabel(chapter.number)));
    link.append(el('span', 'row-number', String(chapter.number)), main);
    if (chapter.isNew) link.append(el('span', 'badge badge-new', t.isNew));
    if (chapter.translated) link.append(el('span', 'badge', t.translated));
    const item = el('li');
    item.append(link);
    list.append(item);
  }
  nodes.push(list);
  show(...nodes);
};

const pagerLink = (className, style, label, url) => {
  if (!url) {
    const disabled = el('span', `${className} button button-disabled`, label);
    disabled.setAttribute('role', 'link');
    disabled.setAttribute('aria-disabled', 'true');
    return disabled;
  }
  const link = el('a', `${className} button ${style}`, label);
  link.href = readHash(url);
  return link;
};

// A body paragraph. `data-index` is its place in the chapter, for the reading position.
const paragraphNodes = (paragraph, index) => {
  const text = paragraph.translated
    ? el('p', 'paragraph', paragraph.translated)
    : ja(el('p', 'paragraph', paragraph.original));
  text.dataset.index = index;
  return showOriginal && paragraph.translated
    ? [text, ja(el('p', 'paragraph-original', paragraph.original))]
    : [text];
};

const renderChapterBody = (chapter, shown) => {
  const body = el('div', 'chapter-body');
  chapter.paragraphs.slice(0, shown).forEach((paragraph, index) => {
    body.append(...paragraphNodes(paragraph, index));
  });
  return body;
};

// What follows the text: the way to the neighbor chapters, or the translation progress
// while the rest of the chapter is still to come.
const chapterTail = (chapter, complete, percent) => {
  if (!complete) {
    const tail = el('div', 'chapter-tail chapter-progress');
    tail.append(el('div', 'spinner'), el('p', 'chapter-progress-text', t.translating(percent)));
    return tail;
  }
  const pager = el('nav', 'chapter-tail pager');
  pager.append(
    pagerLink('pager-prev', 'button-tinted', t.prev, chapter.prevUrl),
    pagerLink('pager-next', 'button-filled', t.next, chapter.nextUrl),
  );
  return pager;
};

const renderChapter = (chapter, shown, complete, percent = 0) => {
  const key = novelKey(chapter.site, chapter.novelId);
  lastNovelHash = novelHash(chapter.site, chapter.novelId);
  setBar({ screen: 'reader', back: { href: lastNovelHash, label: t.chapters }, options: true });
  originalToggle.setAttribute('aria-checked', String(showOriginal));
  originalToggle.onclick = () => {
    showOriginal = !showOriginal;
    storage.set('showOriginal', showOriginal);
    originalToggle.setAttribute('aria-checked', String(showOriginal));
    keepingPlace(() => {
      view.querySelector('.chapter-body')
        .replaceWith(renderChapterBody(reading.chapter, reading.shown));
      const source = view.querySelector('.chapter-source');
      if (source) source.hidden = !showOriginal;
    });
  };

  const head = el('header', 'chapter-head');
  const novelTitle = titleNode('p', 'chapter-novel', key, chapter.novelTitle);
  if (novelTitle) head.append(novelTitle);
  head.append(chapter.translatedTitle
    ? el('h1', 'chapter-title', chapter.translatedTitle)
    : ja(el('h1', 'chapter-title', chapter.title)));
  if (chapter.translatedSubtitle) {
    head.append(el('p', 'chapter-subtitle', chapter.translatedSubtitle));
  } else if (chapter.subtitle) {
    head.append(ja(el('p', 'chapter-subtitle', chapter.subtitle)));
  }
  const sourceTitle = [chapter.title, chapter.subtitle].filter(Boolean).join(' / ');
  if (sourceTitle && chapter.translatedTitle) {
    const source = ja(el('p', 'chapter-source', sourceTitle));
    source.hidden = !showOriginal;
    head.append(source);
  }

  // Read before the screen is drawn: drawing it scrolls, and scrolling saves the place.
  const last = storage.get('lastRead', {})[key];
  const resumeAt = last && last.url === chapter.url ? last.paragraph || 0 : 0;

  show(head, renderChapterBody(chapter, shown), chapterTail(chapter, complete, percent));
  reading = { chapter, shown, complete, resumeAt: !complete && resumeAt >= shown ? resumeAt : null };
  setToolbarLink(toolbarPrev, chapter.prevUrl);
  setToolbarLink(toolbarNext, chapter.nextUrl);
  toolbar.hidden = false;
  scrollToParagraph(resumeAt < shown ? resumeAt : 0);
  syncToolbar();
  savePosition();

  // A chapter opened directly has no translated work title yet.
  if (!novelTitles.has(key)) {
    fetchLibrary().then(() => {
      const drawn = view.querySelector('.chapter-novel');
      const title = titleNode('p', 'chapter-novel', key, chapter.novelTitle);
      if (drawn && title && reading !== null && reading.chapter.url === chapter.url) {
        drawn.replaceWith(title);
      }
    }, () => {});
  }
};

// Adds what was translated since the chapter was drawn, without moving the text.
const extendChapter = (chapter, shown, complete, percent = 0) => {
  const body = view.querySelector('.chapter-body');
  for (let index = reading.shown; index < shown; index += 1) {
    body.append(...paragraphNodes(chapter.paragraphs[index], index));
  }
  const { resumeAt } = reading;
  reading = { chapter, shown: Math.max(shown, reading.shown), complete, resumeAt };
  view.querySelector('.chapter-tail').replaceWith(chapterTail(chapter, complete, percent));
  setToolbarLink(toolbarPrev, chapter.prevUrl);
  setToolbarLink(toolbarNext, chapter.nextUrl);
  // The saved place is drawn now. A reader who is still at the top is taken there.
  if (resumeAt !== null && resumeAt < reading.shown && window.scrollY <= 0) {
    reading.resumeAt = null;
    scrollToParagraph(resumeAt);
    savePosition();
  }
  // A whole chapter that does not reach the saved place is a changed chapter.
  if (complete) reading.resumeAt = null;
  syncToolbar();
};

const percentOf = (progress) =>
  (progress.total > 0 ? Math.floor((progress.translated / progress.total) * 100) : 0);

// The panel shown while a chapter is opened. Once the Mac reports that it translates the
// chapter, the panel says so, shows how far the translation is, and offers to read the
// translated part at once.
const openingPanel = (onReadNow) => {
  const box = notice(t.opening, t.openingDetail, true);
  const title = box.querySelector('.notice-title');
  const text = box.querySelector('.notice-text');
  const percent = el('p', 'notice-percent');
  percent.hidden = true;
  const track = el('div', 'progress');
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', '100');
  track.hidden = true;
  const value = el('div', 'progress-value');
  track.append(value);
  const timer = el('p', 'notice-text notice-timer', t.elapsed(0));
  timer.setAttribute('aria-hidden', 'true');
  const readNow = el('button', 'button button-filled read-now', t.readNow);
  readNow.type = 'button';
  readNow.hidden = true;
  readNow.setAttribute('aria-disabled', 'true');
  readNow.addEventListener('click', () => {
    if (readNow.getAttribute('aria-disabled') !== 'true') onReadNow();
  });
  box.append(percent, track, timer, readNow);
  return {
    box,
    timer,
    setProgress(progress) {
      const done = percentOf(progress);
      // Changed only when it differs, so a screen reader announces each state once.
      if (title.textContent !== t.untranslated) title.textContent = t.untranslated;
      if (text.textContent !== t.untranslatedDetail) text.textContent = t.untranslatedDetail;
      percent.textContent = t.translatedPercent(done);
      percent.hidden = false;
      track.hidden = false;
      track.setAttribute('aria-valuenow', String(done));
      value.style.setProperty('--progress', String(done));
      readNow.hidden = false;
      readNow.setAttribute('aria-disabled', String(progress.translated === 0));
    },
  };
};

// Asks for a chapter until the Mac answers. The request is sent again after a lost
// connection: the Mac goes on translating, and the request then waits for that work or
// gets its result. An answer of the server is final.
const requestChapter = async (url, isCurrent) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await api('/api/chapter', { url });
    } catch (error) {
      if (error.status !== undefined || attempt === RECONNECTS || !isCurrent()) throw error;
      await sleep(RECONNECT_MS);
    }
  }
};

// Reports the translation progress of a chapter to `onProgress` until it is stopped or
// the reader leaves. `have` gives the number of translated entries on screen, or null
// when only the counts are wanted.
const watchProgress = (url, isCurrent, have, onProgress) => {
  let stopped = false;
  const ask = async () => {
    try {
      const progress = await api('/api/chapter/progress', { url, have: have() });
      if (!stopped && isCurrent() && progress.state === 'translating') onProgress(progress);
    } catch {
      // The next question may succeed, and the chapter request reports real failures.
    }
  };
  (async () => {
    while (!stopped && isCurrent()) {
      await ask();
      await sleep(PROGRESS_INTERVAL_MS);
    }
  })();
  return {
    ask,
    stop() {
      stopped = true;
    },
  };
};

// Draws the translated part of a chapter, or what was translated since it was drawn.
// `shownEntries` counts the translated entries on screen, title and subtitle included;
// the new count is returned.
const drawLive = (progress, shownEntries) => {
  const percent = percentOf(progress);
  if (!progress.chapter || progress.translated <= shownEntries) {
    const text = view.querySelector('.chapter-progress-text');
    if (text) text.textContent = t.translating(percent);
    return shownEntries;
  }
  const { chapter } = progress;
  // The entries before the body are the title and, when there is one, the subtitle.
  const shown = Math.max(0, progress.translated - (progress.total - chapter.paragraphs.length));
  if (reading === null) renderChapter(chapter, shown, false, percent);
  else extendChapter(chapter, shown, false, percent);
  return progress.translated;
};

// The translation failed while its first part was being read. The text stays; only
// the progress line turns into the error.
const failLive = (error, retry) => {
  const failed = el('div', 'chapter-tail chapter-progress');
  const button = el('button', 'button button-tinted', t.retry);
  button.type = 'button';
  button.addEventListener('click', retry);
  failed.append(el('p', 'notice-error', error.message || String(error)), button);
  view.querySelector('.chapter-tail').replaceWith(failed);
};

const openChapter = async (url) => {
  const current = ++generation;
  const isCurrent = () => current === generation;
  // Back leads to the chapter list the reader came from, when there is one.
  setBar({
    screen: 'reader',
    back: lastNovelHash === null
      ? { href: '#/', label: t.library }
      : { href: lastNovelHash, label: t.chapters },
  });
  // Null until the reader chooses to read while the translation runs. From then on,
  // the number of translated entries on screen.
  let liveEntries = null;
  const panel = openingPanel(() => {
    liveEntries = 0;
    watch.ask();
  });
  const startedAt = Date.now();
  show(panel.box);
  openingTimer = setInterval(() => {
    panel.timer.textContent = t.elapsed(Math.round((Date.now() - startedAt) / 1000));
  }, 1000);
  const watch = watchProgress(url, isCurrent, () => liveEntries, (progress) => {
    if (liveEntries === null) panel.setProgress(progress);
    else liveEntries = drawLive(progress, liveEntries);
  });

  let chapter;
  try {
    chapter = await requestChapter(url, isCurrent);
  } catch (error) {
    if (!isCurrent()) return;
    if (reading === null) showError(error, () => openChapter(url));
    else failLive(error, () => openChapter(url));
    return;
  } finally {
    watch.stop();
  }
  if (!isCurrent()) return;
  if (reading === null) renderChapter(chapter, chapter.paragraphs.length, true);
  else extendChapter(chapter, chapter.paragraphs.length, true);

  if (chapter.nextUrl) {
    // The server ignores this unless next-chapter prefetch is turned on in the app.
    api('/api/prefetch', { url: chapter.nextUrl }).catch(() => {});
  }
};

const route = () => {
  const parts = location.hash.replace(/^#\/?/, '').split('/');
  let decoded;
  try {
    decoded = parts.map(decodeURIComponent);
  } catch {
    decoded = [];
  }
  if (decoded[0] === 'novel' && decoded.length === 3) {
    renderNovel(decoded[1], decoded[2]);
  } else if (decoded[0] === 'read' && decoded.length === 2 && decoded[1]) {
    openChapter(decoded[1]);
  } else {
    renderLibrary();
  }
  view.focus({ preventScroll: true });
};

const start = async () => {
  try {
    const config = await api('/api/config');
    if (MESSAGES[config.language]) {
      t = MESSAGES[config.language];
      document.documentElement.lang = config.language;
    }
  } catch {
    // The reader stays in Korean when the language cannot be read.
  }
  document.getElementById('toggle-original-label').textContent = t.showOriginal;
  optionsButton.setAttribute('aria-label', t.displayOptions);
  optionsPanel.setAttribute('aria-label', t.displayOptions);
  fontSmaller.setAttribute('aria-label', t.smallerText);
  fontLarger.setAttribute('aria-label', t.largerText);
  for (const glyph of document.querySelectorAll('.glyph-small, .glyph-large')) {
    glyph.textContent = t.glyph;
  }
  document.getElementById('toolbar-prev-label').textContent = t.prev;
  document.getElementById('toolbar-next-label').textContent = t.next;
  toolbarPrev.setAttribute('aria-label', t.prev);
  toolbarNext.setAttribute('aria-label', t.next);
  window.addEventListener('hashchange', route);
  route();
};

start();
