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

// Incremented on every navigation so a slow response cannot overwrite a newer screen.
let generation = 0;
let openingTimer = null;
let headingObserver = null;
let observedHeading = null;
// The chapter list most recently shown or read from, for Back while a chapter loads.
let lastNovelHash = null;
// Titles seen in the library, so the chapter list can show its work's title.
const novelTitles = new Map();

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
    throw new Error(known || (payload && payload.error) || `HTTP ${response.status}`);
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

let fontStep = applyFontStep(storage.get('fontStep', DEFAULT_FONT_STEP));
fontSmaller.addEventListener('click', () => {
  fontStep = applyFontStep(fontStep - 1);
});
fontLarger.addEventListener('click', () => {
  fontStep = applyFontStep(fontStep + 1);
});

let showOriginal = storage.get('showOriginal', false) === true;

const setOptionsOpen = (open) => {
  optionsPanel.hidden = !open;
  optionsButton.setAttribute('aria-expanded', String(open));
};
optionsButton.addEventListener('click', () => setOptionsOpen(optionsPanel.hidden));
// `pointerdown`, because Safari on iOS sends no `click` for a tap on plain content.
document.addEventListener('pointerdown', (event) => {
  if (!optionsPanel.contains(event.target) && !optionsButton.contains(event.target)) {
    setOptionsOpen(false);
  }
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

const show = (...nodes) => {
  stopOpeningTimer();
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

const renderLibrary = async () => {
  const current = ++generation;
  setBar({ screen: 'library' });
  show(notice(null, t.loading, true));
  let novels;
  try {
    novels = await api('/api/library');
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
  const list = el('ul', 'list');
  for (const novel of novels) {
    novelTitles.set(novelKey(novel.site, novel.novelId), novel.title);
    const link = el('a', 'row');
    link.href = novelHash(novel.site, novel.novelId);
    const main = el('span', 'row-main');
    main.append(
      ja(el('span', 'row-title', novel.title)),
      el('span', 'row-meta', [
        SITE_LABELS[novel.site] || novel.site,
        novel.author,
        t.translatedCount(novel.translatedChapterCount),
      ].filter(Boolean).join(' · ')),
    );
    link.append(main);
    if (novel.newEpisodeCount > 0) {
      link.append(el('span', 'badge badge-new', t.newCount(novel.newEpisodeCount)));
    }
    const item = el('li');
    item.append(link);
    list.append(item);
  }
  show(heading, list);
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
      novelTitles.has(key) || (last && last.novelTitle)
        ? null
        : api('/api/library').then((novels) => {
            for (const novel of novels) {
              novelTitles.set(novelKey(novel.site, novel.novelId), novel.title);
            }
          }, () => {}),
    ]);
  } catch (error) {
    if (current === generation) showError(error, () => renderNovel(site, novelId));
    return;
  }
  if (current !== generation) return;
  const title = novelTitles.get(key) || (last && last.novelTitle);
  const nodes = [title ? ja(el('h1', 'large-title', title)) : el('h1', 'large-title', t.chapters)];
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

const renderChapterBody = (chapter) => {
  const body = el('div', 'chapter-body');
  for (const paragraph of chapter.paragraphs) {
    body.append(paragraph.translated
      ? el('p', 'paragraph', paragraph.translated)
      : ja(el('p', 'paragraph', paragraph.original)));
    if (showOriginal && paragraph.translated) {
      body.append(ja(el('p', 'paragraph-original', paragraph.original)));
    }
  }
  return body;
};

const renderChapter = (chapter) => {
  lastNovelHash = novelHash(chapter.site, chapter.novelId);
  setBar({ screen: 'reader', back: { href: lastNovelHash, label: t.chapters }, options: true });
  originalToggle.setAttribute('aria-checked', String(showOriginal));
  originalToggle.onclick = () => {
    showOriginal = !showOriginal;
    storage.set('showOriginal', showOriginal);
    originalToggle.setAttribute('aria-checked', String(showOriginal));
    view.querySelector('.chapter-body').replaceWith(renderChapterBody(chapter));
    const source = view.querySelector('.chapter-source');
    if (source) source.hidden = !showOriginal;
  };

  const head = el('header', 'chapter-head');
  if (chapter.novelTitle) head.append(ja(el('p', 'chapter-novel', chapter.novelTitle)));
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

  const pager = el('nav', 'pager');
  pager.append(
    pagerLink('pager-prev', 'button-tinted', t.prev, chapter.prevUrl),
    pagerLink('pager-next', 'button-filled', t.next, chapter.nextUrl),
  );

  show(head, renderChapterBody(chapter), pager);
  window.scrollTo(0, 0);
};

const openChapter = async (url) => {
  const current = ++generation;
  // Back leads to the chapter list the reader came from, when there is one.
  setBar({
    screen: 'reader',
    back: lastNovelHash === null
      ? { href: '#/', label: t.library }
      : { href: lastNovelHash, label: t.chapters },
  });
  const startedAt = Date.now();
  const opening = notice(t.opening, t.openingDetail, true);
  const elapsed = el('p', 'notice-text notice-timer', t.elapsed(0));
  elapsed.setAttribute('aria-hidden', 'true');
  opening.append(elapsed);
  show(opening);
  openingTimer = setInterval(() => {
    elapsed.textContent = t.elapsed(Math.round((Date.now() - startedAt) / 1000));
  }, 1000);

  let chapter;
  try {
    chapter = await api('/api/chapter', { url });
  } catch (error) {
    if (current === generation) showError(error, () => openChapter(url));
    return;
  }
  if (current !== generation) return;

  const lastRead = storage.get('lastRead', {});
  lastRead[novelKey(chapter.site, chapter.novelId)] = {
    url: chapter.url,
    chapterNumber: chapter.chapterNumber,
    novelTitle: chapter.novelTitle,
  };
  storage.set('lastRead', lastRead);
  renderChapter(chapter);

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
  window.addEventListener('hashchange', route);
  route();
};

start();
