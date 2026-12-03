(() => {
  'use strict';

  const MIN_SCALE = 1;
  const MAX_SCALE = 20;
  const DRAG_THRESHOLD_PX = 4;
  const TALL_ASPECT_RATIO = 2;

  // Active photo session state
  let scale = 1;
  let rotation = 0; // degrees: 0, 90, 180, 270
  let panX = 0;
  let panY = 0;
  let isDragging = false;
  let didDrag = false;
  let dragStartClientX = 0;
  let dragStartClientY = 0;
  let dragStartPanX = 0;
  let dragStartPanY = 0;

  let activeImg = null;
  let activeTargetEl = null; // Photo wrapper or <img>
  let activeBgEl = null; // X's sibling CSS background-image div
  let activeStageEl = null; // Media stage viewport (clipped cleanly before comments sidebar)
  let activeBottomBarEl = null; // X's 48px bottom action bar below the media stage
  let activePath = '';
  let rafId = 0;
  let transitionTimer = 0;
  let didDragResetTimer = 0;
  let modalOpenCheckTimer = 0;

  // Stores original inline styles for every modified element so reset is 100% clean
  const savedStyles = new Map();

  // Tracks orig upgrade state per <img>: 'loading' | 'loaded' | 'error'
  const origStatus = new WeakMap();

  // Lazily created X-native floating toolbar
  let toolbarRoot = null;
  let btnZoomOut = null;
  let btnZoomReset = null;
  let btnZoomIn = null;
  let btnRotate = null;
  let btnOpenOrig = null;
  let toolbarHoverImg = null;
  let toolbarHoverStage = null;
  let toolbarHoverBottomBar = null;

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function isEditableTarget(target) {
    if (!(target instanceof Element)) return false;
    const tag = target.tagName;
    return (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      target.isContentEditable
    );
  }

  function isMediaUrl(urlStr) {
    if (!urlStr) return false;
    return (
      urlStr.includes('pbs.twimg.com/media/') ||
      urlStr.includes('pbs.twimg.com/card_img/') ||
      urlStr.includes('pbs.twimg.com/ext_tw_video_thumb/')
    );
  }

  function toOrigUrl(urlStr) {
    try {
      const url = new URL(urlStr, location.href);
      if (!url.hostname.endsWith('twimg.com')) return null;
      url.pathname = url.pathname.replace(/:(orig|large|medium|small|thumb|4096x4096)$/i, '');
      url.searchParams.set('name', 'orig');
      return url.toString();
    } catch {
      return null;
    }
  }

  function isOrigUrl(urlStr) {
    try {
      const url = new URL(urlStr, location.href);
      return url.searchParams.get('name') === 'orig';
    } catch {
      return false;
    }
  }

  function isTransformed() {
    return scale > 1 || rotation !== 0;
  }

  function findPhotoImgFromTarget(target) {
    if (!(target instanceof Element)) return null;

    if (target.tagName === 'IMG' && isMediaUrl(target.currentSrc || target.src)) {
      return target;
    }

    const directImg = target.closest('img');
    if (directImg && isMediaUrl(directImg.currentSrc || directImg.src)) {
      return directImg;
    }

    const parent = target.parentElement;
    if (parent) {
      const siblingImgs = parent.querySelectorAll('img[src*="pbs.twimg.com/media/"]');
      if (siblingImgs.length === 1) return siblingImgs[0];
    }

    const photoContainer = target.closest('[data-testid="tweetPhoto"]');
    if (photoContainer) {
      const imgs = photoContainer.querySelectorAll('img[src*="pbs.twimg.com/media/"]');
      if (imgs.length === 1) return imgs[0];
    }

    return null;
  }

  function getModalDialog(target) {
    if (target instanceof Element) {
      const d = target.closest('[role="dialog"], [aria-modal="true"]');
      if (d) return d;
    }
    if (location.pathname.includes('/photo/')) {
      return document.querySelector('[role="dialog"], [aria-modal="true"]');
    }
    return null;
  }

  function isInsideCommentsSidebar(target) {
    if (!(target instanceof Element)) return false;
    return Boolean(
      target.closest(
        'article, [data-testid="tweet"], [data-testid="cellInnerDiv"], [aria-label*="Timeline"]'
      )
    );
  }

  function getVisibleArea(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return 0;
    const visW = Math.max(0, Math.min(r.right, window.innerWidth) - Math.max(r.left, 0));
    const visH = Math.max(0, Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0));
    return visW * visH;
  }

  function getPhotoSlideIndex() {
    const match = location.pathname.match(/\/photo\/(\d+)/);
    return match ? Math.max(0, parseInt(match[1], 10) - 1) : -1;
  }

  function isSlideVisiblyRendered(img, dialog) {
    if (!img || !img.isConnected) return false;
    if (getVisibleArea(img) === 0) return false;

    const imgStyle = getComputedStyle(img);
    if (imgStyle.display === 'none' || imgStyle.visibility === 'hidden') return false;

    let el = img.parentElement;
    while (el && el !== dialog && el !== document.body) {
      if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) {
        return false;
      }
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) {
        return false;
      }
      el = el.parentElement;
    }
    return true;
  }

  function findVisibleModalImage(dialog) {
    const scope = dialog || document.querySelector('[role="dialog"], [aria-modal="true"]') || document;
    const allCandidates = Array.from(scope.querySelectorAll('img[src*="pbs.twimg.com/media/"]')).filter(
      (img) => !isInsideCommentsSidebar(img)
    );
    if (allCandidates.length === 0) return null;

    const visible = allCandidates.filter((img) => isSlideVisiblyRendered(img, scope));
    if (visible.length === 1) return visible[0];

    // If multiple slides report visible (e.g. stacked or adjacent carousel peek),
    // match the /photo/N index from X's URL first.
    const slideIdx = getPhotoSlideIndex();
    if (slideIdx >= 0 && slideIdx < allCandidates.length) {
      const indexed = allCandidates[slideIdx];
      if (visible.includes(indexed)) return indexed;
    }

    const pool = visible.length > 0 ? visible : allCandidates;
    let bestImg = null;
    let bestScore = 0;

    for (const img of pool) {
      const area = getVisibleArea(img);
      if (area > bestScore) {
        bestScore = area;
        bestImg = img;
      }
    }

    return bestImg;
  }

  function findImageAtPoint(clientX, clientY, dialog) {
    if (typeof clientX !== 'number' || typeof clientY !== 'number') return null;
    const stack = document.elementsFromPoint(clientX, clientY);
    for (const el of stack) {
      if (toolbarRoot && toolbarRoot.contains(el)) continue;
      if (isInsideCommentsSidebar(el)) return null;
      if (el.tagName === 'IMG' && isMediaUrl(el.currentSrc || el.src)) {
        if (isSlideVisiblyRendered(el, dialog)) return el;
      }
    }
    return null;
  }

  function getModalImage(target, clientX, clientY) {
    if (!(target instanceof Element)) return null;

    const dialog = target.closest('[role="dialog"], [aria-modal="true"]');
    const inPhotoRoute = location.pathname.includes('/photo/');
    if (!inPhotoRoute && !dialog) return null;

    if (toolbarRoot && toolbarRoot.contains(target)) {
      return getCurrentModalImage();
    }

    if (target.closest('button, [role="button"], a[href], input, textarea')) {
      return null;
    }

    // Ignore events inside the right-hand comments/replies sidebar
    if (isInsideCommentsSidebar(target)) {
      return null;
    }

    const atPoint = findImageAtPoint(clientX, clientY, dialog);
    if (atPoint) return atPoint;

    const direct = findPhotoImgFromTarget(target);
    if (direct && !isInsideCommentsSidebar(direct) && isSlideVisiblyRendered(direct, dialog)) {
      return direct;
    }

    const visibleImg = findVisibleModalImage(dialog);
    if (!visibleImg) return null;

    // Verify pointer is within the media stage (not in empty space of the comments column)
    if (dialog) {
      const bg = findBackgroundSibling(visibleImg);
      const { stageEl } = findMediaLayout(resolveTransformTarget(visibleImg, bg));
      if (stageEl && stageEl.isConnected) {
        const sr = stageEl.getBoundingClientRect();
        const px = typeof clientX === 'number' ? clientX : target.getBoundingClientRect().left;
        if (sr.width > 100 && sr.right > 50 && px >= sr.right - 4) {
          return null;
        }
      }
    }

    return visibleImg;
  }

  function getCurrentModalImage() {
    const dialog = document.querySelector('[role="dialog"], [aria-modal="true"]');
    if (
      activeImg &&
      activeImg.isConnected &&
      (!activePath || location.pathname === activePath) &&
      isSlideVisiblyRendered(activeImg, dialog)
    ) {
      return activeImg;
    }
    if (!location.pathname.includes('/photo/')) return null;
    return findVisibleModalImage(dialog);
  }

  function findBackgroundSibling(img) {
    const parent = img.parentElement;
    if (!parent) return null;
    for (const child of parent.children) {
      if (child === img || child.tagName !== 'DIV') continue;
      const bg = child.style.backgroundImage;
      if (bg && bg.includes('twimg.com')) {
        return child;
      }
    }
    return null;
  }

  function resolveTransformTarget(img, bgEl) {
    const parent = img.parentElement;
    if (
      parent &&
      bgEl &&
      !parent.querySelector('button, [role="button"], a[href]') &&
      parent.children.length <= 3
    ) {
      return parent;
    }
    return img;
  }

  function hasRightSidebarSibling(el) {
    const parent = el.parentElement;
    if (!parent || parent.children.length < 2) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 100 || rect.height < window.innerHeight * 0.5) return false;

    for (const sib of parent.children) {
      if (sib === el) continue;
      const sr = sib.getBoundingClientRect();
      if (
        sr.width >= 220 &&
        sr.height >= window.innerHeight * 0.5 &&
        sr.left >= rect.right - 8
      ) {
        return true;
      }
    }
    return false;
  }

  function findBottomBarSibling(el) {
    const parent = el.parentElement;
    if (!parent || parent.children.length < 2) return null;
    const rect = el.getBoundingClientRect();
    if (rect.height < window.innerHeight * 0.5) return null;

    for (const sib of parent.children) {
      if (sib === el) continue;
      const sr = sib.getBoundingClientRect();
      if (
        sr.height >= 28 &&
        sr.height <= 100 &&
        sr.width >= rect.width * 0.4 &&
        sr.top >= rect.bottom - 8
      ) {
        return sib;
      }
    }
    return null;
  }

  /**
   * Finds the media viewport container and its companion bottom action bar
   * inside X's /photo/ modal so zoomed images stay cleanly clipped inside the
   * media stage and controls sit naturally in X's bottom bar.
   */
  function findMediaLayout(targetEl) {
    const dialog = targetEl.closest('[role="dialog"], [aria-modal="true"]');
    let el = targetEl.parentElement;
    let lastLargeEl = null;
    let depth = 0;

    while (el && el !== document.body && el !== document.documentElement && depth < 16) {
      const rect = el.getBoundingClientRect();

      const bottomBar = findBottomBarSibling(el);
      if (bottomBar) {
        // Only clip at `el` if it spans the full width of the media column;
        // if `el` is tightly sized to a narrow image, clip at `el.parentElement`
        // (the full-width media pane) so the zoomed image fills the entire preview pane.
        const parent = el.parentElement;
        const parentRect = parent ? parent.getBoundingClientRect() : rect;
        const stageEl = rect.width >= parentRect.width - 16 ? el : parent || el;
        return { stageEl, bottomBarEl: bottomBar };
      }

      if (hasRightSidebarSibling(el)) {
        const bottomBarInside = Array.from(el.children).find((child) => {
          const sr = child.getBoundingClientRect();
          return sr.height >= 28 && sr.height <= 100 && sr.width >= rect.width * 0.4;
        }) || null;
        return { stageEl: el, bottomBarEl: bottomBarInside };
      }

      // Track the outermost stationary container spanning the media stage (not an inner carousel slide)
      if (
        rect.width >= window.innerWidth * 0.45 &&
        rect.height >= window.innerHeight * 0.7 &&
        rect.left >= -20 &&
        rect.right <= window.innerWidth + 20
      ) {
        lastLargeEl = el;
      }

      if (el === dialog) {
        const stageEl = lastLargeEl || el;
        return { stageEl, bottomBarEl: findBottomBarSibling(stageEl) };
      }

      el = el.parentElement;
      depth += 1;
    }

    const stageEl = lastLargeEl || dialog || targetEl.parentElement;
    return { stageEl, bottomBarEl: stageEl ? findBottomBarSibling(stageEl) : null };
  }

  function saveInlineStyle(el, props) {
    let record = savedStyles.get(el);
    if (!record) {
      record = {};
      savedStyles.set(el, record);
    }
    for (const prop of props) {
      if (!(prop in record)) {
        record[prop] = el.style[prop];
      }
    }
  }

  function restoreAllSavedStyles() {
    for (const [el, record] of savedStyles.entries()) {
      for (const [prop, val] of Object.entries(record)) {
        el.style[prop] = val;
      }
    }
    savedStyles.clear();
  }

  function ensureStageClipping(targetEl, stageEl) {
    // 1. Bypass clipping on tight inner wrappers between targetEl and stageEl,
    //    but NEVER strip overflow from a scrolled carousel container (doing so resets
    //    scrollLeft to 0 and teleports slide 2+ off-screen!).
    let el = targetEl.parentElement;
    let depth = 0;
    let effectiveClipBoundary = stageEl;

    while (el && el !== stageEl && el !== document.body && depth < 16) {
      const isScrollCarousel =
        el.scrollLeft > 0 ||
        el.scrollTop > 0 ||
        el.scrollWidth > el.clientWidth + 4 ||
        el.scrollHeight > el.clientHeight + 4;

      if (isScrollCarousel) {
        effectiveClipBoundary = el;
        break;
      }

      const computed = getComputedStyle(el);
      const clipsOverflow =
        computed.overflow !== 'visible' ||
        computed.overflowX !== 'visible' ||
        computed.overflowY !== 'visible';
      const hasContain = computed.contain && computed.contain !== 'none';
      const hasClipPath = computed.clipPath && computed.clipPath !== 'none';

      if (clipsOverflow || hasContain || hasClipPath) {
        saveInlineStyle(el, ['overflow', 'overflowX', 'overflowY', 'contain', 'clipPath']);
        if (clipsOverflow) el.style.overflow = 'visible';
        if (hasContain) el.style.contain = 'none';
        if (hasClipPath) el.style.clipPath = 'none';
      }

      el = el.parentElement;
      depth += 1;
    }

    // 2. Enforce clean clipping at the media stage boundary (unless a scroll-snap
    //    carousel already clips at the viewport boundary, in which case leave its overflow intact)
    if (
      effectiveClipBoundary &&
      effectiveClipBoundary === stageEl &&
      stageEl !== document.body &&
      stageEl.scrollLeft === 0 &&
      stageEl.scrollWidth <= stageEl.clientWidth + 4
    ) {
      saveInlineStyle(stageEl, ['overflow', 'overflowX', 'overflowY']);
      stageEl.style.overflow = 'hidden';
    }

    // Keep X's bottom action bar clickable above the zoomed photo if stageEl wraps both
    if (activeBottomBarEl && activeBottomBarEl.isConnected) {
      saveInlineStyle(activeBottomBarEl, ['position', 'zIndex']);
      if (getComputedStyle(activeBottomBarEl).position === 'static') {
        activeBottomBarEl.style.position = 'relative';
      }
      activeBottomBarEl.style.zIndex = '10';
    }

    // 3. Prepare transformed element without punching over X's modal controls
    saveInlineStyle(targetEl, ['position', 'willChange', 'transformOrigin', 'transform', 'cursor']);
    if (getComputedStyle(targetEl).position === 'static') {
      targetEl.style.position = 'relative';
    }
    targetEl.style.willChange = 'transform';
    targetEl.style.transformOrigin = 'center center';
  }

  function revealCrispImg(img, bgEl) {
    saveInlineStyle(img, ['opacity', 'zIndex', 'objectFit']);
    img.style.opacity = '1';
    img.style.zIndex = '1';
    img.style.objectFit = 'contain';

    if (bgEl) {
      saveInlineStyle(bgEl, ['opacity', 'visibility']);
      bgEl.style.opacity = '0';
      bgEl.style.visibility = 'hidden';
    }
  }

  function upgradeToOrig(img, bgEl) {
    const currentSrc = img.currentSrc || img.src;
    const origUrl = toOrigUrl(currentSrc);
    if (!origUrl) return;

    const status = origStatus.get(img);
    if (status === 'loaded') {
      revealCrispImg(img, bgEl);
      return;
    }
    if (status === 'loading') return;

    if (isOrigUrl(currentSrc) && img.complete && img.naturalWidth > 0) {
      img.removeAttribute('srcset');
      origStatus.set(img, 'loaded');
      revealCrispImg(img, bgEl);
      updateToolbar();
      return;
    }

    origStatus.set(img, 'loading');
    updateToolbar();

    const preloader = new Image();
    preloader.decoding = 'async';

    preloader.onload = () => {
      img.removeAttribute('srcset');
      img.src = origUrl;
      origStatus.set(img, 'loaded');

      if (activeImg === img && isTransformed()) {
        revealCrispImg(img, bgEl);
      }
      if (activeImg === img || toolbarHoverImg === img) {
        updateToolbar();
      }
    };

    preloader.onerror = () => {
      origStatus.set(img, 'error');
      if (activeImg === img || toolbarHoverImg === img) {
        updateToolbar();
      }
    };

    preloader.src = origUrl;
  }

  function createSvgIcon(pathD) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.style.display = 'block';
    svg.style.pointerEvents = 'none';

    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', pathD);
    svg.appendChild(path);
    return svg;
  }

  function createToolbarButton(title, content) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    Object.assign(btn.style, {
      all: 'unset',
      boxSizing: 'border-box',
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      height: '26px',
      minWidth: '26px',
      padding: '0 5px',
      borderRadius: '9999px',
      color: '#eff3f4',
      cursor: 'pointer',
      fontSize: '12px',
      fontWeight: '600',
      lineHeight: '1',
      fontVariantNumeric: 'tabular-nums',
      whiteSpace: 'nowrap',
      transition: 'background-color 120ms ease, opacity 120ms ease'
    });

    btn.addEventListener('mouseenter', () => {
      btn.style.backgroundColor = 'rgba(239, 243, 244, 0.14)';
    });
    btn.addEventListener('mouseleave', () => {
      btn.style.backgroundColor = 'transparent';
    });

    if (typeof content === 'string') {
      btn.textContent = content;
    } else {
      btn.appendChild(content);
    }
    return btn;
  }

  function createDivider() {
    const div = document.createElement('span');
    Object.assign(div.style, {
      width: '1px',
      height: '14px',
      background: 'rgba(255, 255, 255, 0.16)',
      margin: '0 2px',
      flexShrink: '0'
    });
    return div;
  }

  function ensureToolbar() {
    if (toolbarRoot && toolbarRoot.isConnected) return;

    toolbarRoot = document.createElement('div');
    toolbarRoot.id = 'x-photo-zoom-toolbar';
    Object.assign(toolbarRoot.style, {
      position: 'fixed',
      bottom: '8px',
      right: '16px',
      zIndex: '2147483647',
      display: 'inline-flex',
      alignItems: 'center',
      gap: '2px',
      height: '32px',
      padding: '0 6px',
      borderRadius: '9999px',
      background: 'rgba(15, 20, 25, 0.72)',
      backdropFilter: 'blur(8px)',
      WebkitBackdropFilter: 'blur(8px)',
      border: '1px solid rgba(255, 255, 255, 0.12)',
      color: '#eff3f4',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
      opacity: '0',
      pointerEvents: 'none',
      transition: 'opacity 140ms ease',
      userSelect: 'none'
    });

    btnZoomOut = createToolbarButton('Zoom out (-)', createSvgIcon('M5 12h14'));
    btnZoomReset = createToolbarButton('Reset zoom & rotation (0)', '100%');
    btnZoomReset.style.padding = '0 7px';
    btnZoomReset.style.minWidth = '46px';
    btnZoomIn = createToolbarButton('Zoom in (+)', createSvgIcon('M12 5v14M5 12h14'));
    btnRotate = createToolbarButton(
      'Rotate 90\u00b0 (R)',
      createSvgIcon('M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6')
    );
    btnOpenOrig = createToolbarButton(
      'Open full-res ORIG in new tab',
      createSvgIcon('M14 3h7v7M10 14L21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5')
    );

    btnZoomOut.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      stepZoom(1 / 1.35);
    });

    btnZoomIn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      stepZoom(1.35);
    });

    btnZoomReset.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      resetZoom();
    });

    btnRotate.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      rotatePhoto();
    });

    btnOpenOrig.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const img = getCurrentModalImage();
      if (!img) return;
      const origUrl = toOrigUrl(img.currentSrc || img.src);
      if (origUrl) {
        window.open(origUrl, '_blank', 'noopener,noreferrer');
      }
    });

    toolbarRoot.append(
      btnZoomOut,
      btnZoomReset,
      btnZoomIn,
      createDivider(),
      btnRotate,
      btnOpenOrig
    );

    document.body.appendChild(toolbarRoot);
  }

  function positionToolbar(stageEl, bottomBarEl) {
    if (!toolbarRoot) return;

    // Preferred: vertically centered on the right side of X's bottom action bar
    // (zero overlap with the photo, aligned cleanly with Reply/Retweet/Like/Share)
    if (bottomBarEl && bottomBarEl.isConnected) {
      const barRect = bottomBarEl.getBoundingClientRect();
      if (barRect.width > 160 && barRect.height >= 28) {
        const rightInset = Math.max(12, window.innerWidth - barRect.right + 12);
        const toolbarW = toolbarRoot.offsetWidth || 190;
        const actionGroup = bottomBarEl.querySelector('[role="group"]');
        const groupRect = actionGroup ? actionGroup.getBoundingClientRect() : null;
        const availableRight = groupRect ? barRect.right - groupRect.right : barRect.width;

        toolbarRoot.style.left = 'auto';
        toolbarRoot.style.right = `${rightInset.toFixed(1)}px`;

        if (availableRight >= toolbarW + 16) {
          const topY = barRect.top + (barRect.height - 32) / 2;
          toolbarRoot.style.top = `${topY.toFixed(1)}px`;
          toolbarRoot.style.bottom = 'auto';
        } else {
          // Very narrow viewport fallback: sit cleanly right above the bottom bar
          const bottomY = Math.max(8, window.innerHeight - barRect.top + 8);
          toolbarRoot.style.top = 'auto';
          toolbarRoot.style.bottom = `${bottomY.toFixed(1)}px`;
        }
        return;
      }
    }

    if (stageEl && stageEl.isConnected) {
      const r = stageEl.getBoundingClientRect();
      // Ignore mid-animation sliding containers; keep current toolbar position until settled
      if (r.right < window.innerWidth * 0.45) return;
      if (r.width > 120 && r.height > 120) {
        const rightInset = Math.max(12, window.innerWidth - r.right + 12);
        const bottomInset = Math.max(12, window.innerHeight - r.bottom + 12);
        toolbarRoot.style.left = 'auto';
        toolbarRoot.style.top = 'auto';
        toolbarRoot.style.right = `${rightInset.toFixed(1)}px`;
        toolbarRoot.style.bottom = `${bottomInset.toFixed(1)}px`;
        return;
      }
    }

    toolbarRoot.style.left = 'auto';
    toolbarRoot.style.top = 'auto';
    toolbarRoot.style.right = '16px';
    toolbarRoot.style.bottom = '8px';
  }

  function hideToolbar() {
    if (!toolbarRoot) return;
    toolbarRoot.style.opacity = '0';
    toolbarRoot.style.pointerEvents = 'none';
  }

  function updateToolbar() {
    const img = activeImg || toolbarHoverImg;
    const stage = activeStageEl || toolbarHoverStage;
    const bottomBar = activeBottomBarEl || toolbarHoverBottomBar;
    if (!img || !img.isConnected) {
      hideToolbar();
      return;
    }

    ensureToolbar();

    const pct = Math.round(scale * 100);
    const status = origStatus.get(img);
    const rotPart = rotation !== 0 ? ` \u00b7 ${rotation}\u00b0` : '';
    const origPart =
      status === 'loaded'
        ? ' \u00b7 ORIG'
        : status === 'loading'
          ? ' \u00b7 ORIG\u2026'
          : '';

    btnZoomReset.textContent = `${pct}%${rotPart}${origPart}`;
    btnZoomOut.style.opacity = scale <= MIN_SCALE ? '0.4' : '1';
    btnZoomIn.style.opacity = scale >= MAX_SCALE ? '0.4' : '1';

    positionToolbar(stage, bottomBar);
    toolbarRoot.style.opacity = '1';
    toolbarRoot.style.pointerEvents = 'auto';
  }

  function flushTransform(animate = false) {
    rafId = 0;
    if (!activeTargetEl) return;

    if (!isTransformed()) {
      activeTargetEl.style.transform = '';
      activeTargetEl.style.cursor = '';
      return;
    }

    ensureStageClipping(activeTargetEl, activeStageEl);

    if (animate) {
      clearTimeout(transitionTimer);
      activeTargetEl.style.transition = 'transform 160ms cubic-bezier(0.2, 0, 0, 1)';
      transitionTimer = setTimeout(() => {
        if (activeTargetEl) activeTargetEl.style.transition = '';
      }, 170);
    } else if (activeTargetEl.style.transition) {
      clearTimeout(transitionTimer);
      activeTargetEl.style.transition = '';
    }

    const baseTransform = savedStyles.get(activeTargetEl)?.transform || '';
    const basePrefix = baseTransform && baseTransform !== 'none' ? `${baseTransform} ` : '';
    const rotStr = rotation !== 0 ? ` rotate(${rotation}deg)` : '';
    activeTargetEl.style.transform = `${basePrefix}translate3d(${panX.toFixed(2)}px, ${panY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})${rotStr}`;
    activeTargetEl.style.cursor = scale > 1 ? (isDragging ? 'grabbing' : 'grab') : '';
    updateToolbar();
  }

  function scheduleTransform(animate = false) {
    if (animate) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      flushTransform(true);
      return;
    }
    if (!rafId) {
      rafId = requestAnimationFrame(() => flushTransform(false));
    }
  }

  function activateImage(img) {
    if (activeImg === img && activeTargetEl && activeImg.isConnected) {
      const layout = findMediaLayout(activeTargetEl);
      activeStageEl = layout.stageEl;
      activeBottomBarEl = layout.bottomBarEl;
      return;
    }
    if (activeImg) {
      resetZoom();
    }
    activeImg = img;
    activeBgEl = findBackgroundSibling(img);
    activeTargetEl = resolveTransformTarget(img, activeBgEl);
    const layout = findMediaLayout(activeTargetEl);
    activeStageEl = layout.stageEl;
    activeBottomBarEl = layout.bottomBarEl;
    activePath = location.pathname;
  }

  function stepZoom(factor) {
    checkActiveStateIntegrity();
    const img = getCurrentModalImage();
    if (!img || !img.isConnected) return;

    toolbarHoverImg = img;
    activateImage(img);
    upgradeToOrig(img, activeBgEl);

    let nextScale = clamp(scale * factor, MIN_SCALE, MAX_SCALE);
    if (factor < 1 && nextScale < 1.05) {
      nextScale = 1;
    }

    if (nextScale === 1 && rotation === 0) {
      resetZoom();
      return;
    }

    if (nextScale === 1) {
      scale = 1;
      panX = 0;
      panY = 0;
    } else {
      const ratio = nextScale / scale;
      panX *= ratio;
      panY *= ratio;
      scale = nextScale;
    }

    scheduleTransform(true);
  }

  function rotatePhoto() {
    checkActiveStateIntegrity();
    const img = getCurrentModalImage();
    if (!img || !img.isConnected) return;

    toolbarHoverImg = img;
    activateImage(img);
    upgradeToOrig(img, activeBgEl);

    rotation = (rotation + 90) % 360;
    if (!isTransformed()) {
      resetZoom();
      return;
    }

    scheduleTransform(true);
  }

  function resetZoom() {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    clearTimeout(transitionTimer);
    if (activeTargetEl) {
      activeTargetEl.style.transition = '';
    }

    scale = 1;
    rotation = 0;
    panX = 0;
    panY = 0;
    isDragging = false;

    restoreAllSavedStyles();
    activeImg = null;
    activeTargetEl = null;
    activeBgEl = null;
    activeStageEl = null;
    activeBottomBarEl = null;
    activePath = '';

    if (toolbarHoverImg && toolbarHoverImg.isConnected && location.pathname.includes('/photo/')) {
      updateToolbar();
    } else {
      toolbarHoverImg = null;
      toolbarHoverStage = null;
      toolbarHoverBottomBar = null;
      hideToolbar();
    }
  }

  function checkActiveStateIntegrity() {
    if (
      activeImg &&
      (!activeImg.isConnected ||
        (activePath && location.pathname !== activePath) ||
        getVisibleArea(activeImg) === 0)
    ) {
      resetZoom();
    }
    if (
      toolbarHoverImg &&
      (!toolbarHoverImg.isConnected ||
        !location.pathname.includes('/photo/') ||
        getVisibleArea(toolbarHoverImg) === 0)
    ) {
      toolbarHoverImg = null;
      toolbarHoverStage = null;
      toolbarHoverBottomBar = null;
      if (!activeImg) hideToolbar();
    }
  }

  function syncToolbarForOpenModal() {
    if (!location.pathname.includes('/photo/')) {
      checkActiveStateIntegrity();
      return;
    }
    const img = findVisibleModalImage();
    if (!img) {
      hideToolbar();
      return;
    }
    toolbarHoverImg = img;
    const bg = findBackgroundSibling(img);
    const layout = findMediaLayout(resolveTransformTarget(img, bg));
    toolbarHoverStage = layout.stageEl;
    if (layout.bottomBarEl) {
      toolbarHoverBottomBar = layout.bottomBarEl;
    } else if (toolbarHoverBottomBar && !toolbarHoverBottomBar.isConnected) {
      toolbarHoverBottomBar = null;
    }
    if (activeImg === img && activeTargetEl) {
      activeStageEl = layout.stageEl;
      activeBottomBarEl = layout.bottomBarEl;
      if (isTransformed()) {
        ensureStageClipping(activeTargetEl, activeStageEl);
      }
    }
    updateToolbar();
  }

  function scheduleModalSync() {
    clearTimeout(modalOpenCheckTimer);
    requestAnimationFrame(() => {
      checkActiveStateIntegrity();
      syncToolbarForOpenModal();
    });
    modalOpenCheckTimer = setTimeout(() => {
      checkActiveStateIntegrity();
      syncToolbarForOpenModal();
    }, 180);
  }

  function normalizeWheelDeltaY(e) {
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;
    else if (e.deltaMode === 2) dy *= 400;
    return dy;
  }

  // 1. Scroll wheel & trackpad pinch: smooth cursor-centered zoom (1x -> 20x)
  window.addEventListener(
    'wheel',
    (e) => {
      checkActiveStateIntegrity();
      const img = getModalImage(e.target, e.clientX, e.clientY);
      if (!img) return;

      e.preventDefault();
      e.stopPropagation();

      activateImage(img);
      upgradeToOrig(img, activeBgEl);

      const dy = normalizeWheelDeltaY(e);
      if (dy === 0) return;

      const factor = e.ctrlKey
        ? Math.exp(-clamp(dy, -80, 80) * 0.012)
        : Math.exp(-clamp(dy, -150, 150) * 0.0022);

      let nextScale = clamp(scale * factor, MIN_SCALE, MAX_SCALE);
      if (dy > 0 && nextScale < 1.02) {
        nextScale = 1;
      }

      if (nextScale === 1 && rotation === 0) {
        resetZoom();
        return;
      }

      if (nextScale === 1) {
        scale = 1;
        panX = 0;
        panY = 0;
      } else {
        const rect = activeTargetEl.getBoundingClientRect();
        const offsetX = e.clientX - (rect.left + rect.width / 2);
        const offsetY = e.clientY - (rect.top + rect.height / 2);
        const ratio = nextScale / scale;

        panX -= offsetX * (ratio - 1);
        panY -= offsetY * (ratio - 1);
        scale = nextScale;
      }

      scheduleTransform(false);
    },
    { passive: false, capture: true }
  );

  // 2. Double-click: smart zoom for tall screenshots, 2.5x cursor-centered for standard images
  window.addEventListener(
    'dblclick',
    (e) => {
      checkActiveStateIntegrity();
      if (toolbarRoot && toolbarRoot.contains(e.target)) return;

      const img = getModalImage(e.target, e.clientX, e.clientY);
      if (!img) return;

      e.preventDefault();
      e.stopPropagation();

      activateImage(img);
      upgradeToOrig(img, activeBgEl);

      if (scale > 1) {
        if (rotation === 0) {
          resetZoom();
        } else {
          scale = 1;
          panX = 0;
          panY = 0;
          scheduleTransform(true);
        }
        return;
      }

      const rect = activeTargetEl.getBoundingClientRect();
      const stageRect = activeStageEl
        ? activeStageEl.getBoundingClientRect()
        : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };

      const natW = img.naturalWidth || rect.width;
      const natH = img.naturalHeight || rect.height;
      const aspect = natW > 0 ? natH / natW : 1;

      if (aspect > TALL_ASPECT_RATIO && rect.width > 0) {
        const targetWidth = Math.min(natW, stageRect.width * 0.85);
        const smartScale = clamp(targetWidth / rect.width, 2, 10);

        const offsetY = e.clientY - (rect.top + rect.height / 2);
        const zoomedHalfH = (rect.height * smartScale) / 2;
        const baseCenterY = rect.top + rect.height / 2;
        const rawPanY = -offsetY * (smartScale - 1);
        const maxPanY = Math.max(0, zoomedHalfH - (baseCenterY - stageRect.top) + 24);
        const minPanY = Math.min(0, stageRect.top + stageRect.height - baseCenterY - zoomedHalfH - 24);

        scale = smartScale;
        panX = 0;
        panY = clamp(rawPanY, minPanY, maxPanY);
      } else {
        const smartScale = 2.5;
        const offsetX = e.clientX - (rect.left + rect.width / 2);
        const offsetY = e.clientY - (rect.top + rect.height / 2);

        scale = smartScale;
        panX = -offsetX * (smartScale - 1);
        panY = -offsetY * (smartScale - 1);
      }

      scheduleTransform(true);
    },
    true
  );

  // 3. Click & drag to pan when zoomed in
  window.addEventListener(
    'mousedown',
    (e) => {
      checkActiveStateIntegrity();
      if (toolbarRoot && toolbarRoot.contains(e.target)) return;

      if (e.button === 1 && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const photoImg = findPhotoImgFromTarget(e.target);
        if (photoImg && (location.pathname.includes('/photo/') || getModalDialog(e.target))) {
          e.preventDefault();
        }
        return;
      }

      if (e.button !== 0 || e.altKey || scale <= 1) return;
      const img = getModalImage(e.target, e.clientX, e.clientY);
      if (!img) return;

      e.preventDefault();
      isDragging = true;
      didDrag = false;
      dragStartClientX = e.clientX;
      dragStartClientY = e.clientY;
      dragStartPanX = panX;
      dragStartPanY = panY;

      scheduleTransform(false);
    },
    true
  );

  window.addEventListener(
    'mousemove',
    (e) => {
      if (isDragging && activeTargetEl) {
        const dx = e.clientX - dragStartClientX;
        const dy = e.clientY - dragStartClientY;

        if (!didDrag && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
          didDrag = true;
        }

        panX = dragStartPanX + dx;
        panY = dragStartPanY + dy;
        scheduleTransform(false);
        return;
      }

      // Surface the bottom-bar controls when inside a /photo/ modal
      if (!location.pathname.includes('/photo/')) {
        if (toolbarHoverImg) {
          toolbarHoverImg = null;
          toolbarHoverStage = null;
          toolbarHoverBottomBar = null;
          if (!activeImg) hideToolbar();
        }
        return;
      }

      if (toolbarRoot && toolbarRoot.contains(e.target)) return;

      const img = getModalImage(e.target, e.clientX, e.clientY);
      if (!img) return;

      toolbarHoverImg = img;
      const bg = findBackgroundSibling(img);
      const targetEl = resolveTransformTarget(img, bg);
      const layout = findMediaLayout(targetEl);
      toolbarHoverStage = layout.stageEl;
      toolbarHoverBottomBar = layout.bottomBarEl;
      updateToolbar();
    },
    { passive: true, capture: true }
  );

  window.addEventListener(
    'mouseup',
    () => {
      if (!isDragging) return;
      isDragging = false;
      if (activeTargetEl) scheduleTransform(false);

      if (didDrag) {
        clearTimeout(didDragResetTimer);
        didDragResetTimer = setTimeout(() => {
          didDrag = false;
        }, 120);
      }
    },
    true
  );

  // 4. Quick-open name=orig (Alt + Click anywhere, Middle-Click in modal) & post-drag suppression
  window.addEventListener(
    'click',
    (e) => {
      if (didDrag) {
        clearTimeout(didDragResetTimer);
        didDrag = false;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }

      if (toolbarRoot && toolbarRoot.contains(e.target)) return;

      if (e.altKey && e.button === 0 && !e.ctrlKey && !e.metaKey) {
        const photoImg = findPhotoImgFromTarget(e.target);
        if (photoImg) {
          const origUrl = toOrigUrl(photoImg.currentSrc || photoImg.src);
          if (origUrl) {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            window.open(origUrl, '_blank', 'noopener,noreferrer');
            return;
          }
        }
      }

      // If user clicks a timeline photo to open the modal, show the bottom-bar controls once rendered
      if (!location.pathname.includes('/photo/') && findPhotoImgFromTarget(e.target)) {
        scheduleModalSync();
      }

      // If user clicks X's carousel arrows, close button, or >> sidebar toggle
      if (activeImg || toolbarHoverImg || location.pathname.includes('/photo/')) {
        const clickedButton =
          e.target instanceof Element &&
          Boolean(e.target.closest('button, [role="button"]'));

        if (clickedButton) {
          scheduleModalSync();
        } else {
          requestAnimationFrame(checkActiveStateIntegrity);
        }
      }
    },
    true
  );

  window.addEventListener(
    'auxclick',
    (e) => {
      if (e.button !== 1) return;
      const inModal =
        location.pathname.includes('/photo/') || Boolean(getModalDialog(e.target));
      if (!inModal) return;

      const photoImg = findPhotoImgFromTarget(e.target);
      if (!photoImg) return;

      const origUrl = toOrigUrl(photoImg.currentSrc || photoImg.src);
      if (!origUrl) return;

      e.preventDefault();
      e.stopPropagation();
      window.open(origUrl, '_blank', 'noopener,noreferrer');
    },
    true
  );

  // 5. Keyboard & navigation shortcuts / resets
  window.addEventListener(
    'keydown',
    (e) => {
      if (isEditableTarget(e.target)) return;
      if (!activeImg && !toolbarHoverImg && !location.pathname.includes('/photo/')) return;

      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (e.key === '0' && activeImg) {
          e.preventDefault();
          resetZoom();
          return;
        }
        if ((e.key === '+' || e.key === '=') && (activeImg || toolbarHoverImg)) {
          e.preventDefault();
          stepZoom(1.35);
          return;
        }
        if (e.key === '-' && activeImg) {
          e.preventDefault();
          stepZoom(1 / 1.35);
          return;
        }
        if ((e.key === 'r' || e.key === 'R') && (activeImg || toolbarHoverImg)) {
          e.preventDefault();
          rotatePhoto();
          return;
        }
      }

      if (e.key === 'Escape') {
        resetZoom();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        resetZoom();
        scheduleModalSync();
      }
    },
    true
  );

  window.addEventListener('popstate', resetZoom);
  window.addEventListener('hashchange', resetZoom);
  window.addEventListener('resize', () => {
    checkActiveStateIntegrity();
    if (activeImg && activeTargetEl) {
      const layout = findMediaLayout(activeTargetEl);
      activeStageEl = layout.stageEl;
      activeBottomBarEl = layout.bottomBarEl;
      positionToolbar(activeStageEl, activeBottomBarEl);
    } else if (toolbarHoverImg && toolbarHoverImg.isConnected) {
      const bg = findBackgroundSibling(toolbarHoverImg);
      const layout = findMediaLayout(resolveTransformTarget(toolbarHoverImg, bg));
      toolbarHoverStage = layout.stageEl;
      toolbarHoverBottomBar = layout.bottomBarEl;
      positionToolbar(toolbarHoverStage, toolbarHoverBottomBar);
    }
  });

  // If the user directly navigated to or refreshed a /photo/ URL, surface the bottom-bar controls
  if (location.pathname.includes('/photo/')) {
    setTimeout(syncToolbarForOpenModal, 250);
  }
})();
