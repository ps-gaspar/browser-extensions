(() => {
  'use strict';

  const MIN_SCALE = 1;
  const MAX_SCALE = 20;
  const DRAG_THRESHOLD_PX = 4;
  const HUD_HIDE_DELAY_MS = 1200;
  const TALL_ASPECT_RATIO = 2;

  // Active zoom session state
  let scale = 1;
  let panX = 0;
  let panY = 0;
  let isDragging = false;
  let didDrag = false;
  let dragStartClientX = 0;
  let dragStartClientY = 0;
  let dragStartPanX = 0;
  let dragStartPanY = 0;

  let activeImg = null;
  let activeTargetEl = null; // Either the photo wrapper or the <img> itself
  let activeBgEl = null; // X's sibling CSS background-image placeholder div
  let activePath = '';
  let rafId = 0;
  let transitionTimer = 0;
  let hudHideTimer = 0;
  let didDragResetTimer = 0;

  // Stores original inline styles for every modified element so reset is 100% clean
  const savedStyles = new Map();

  // Tracks orig upgrade state per <img>: 'loading' | 'loaded' | 'error'
  const origStatus = new WeakMap();

  // Lazily created HUD elements
  let hudRoot = null;
  let hudLabel = null;
  let hudResetBtn = null;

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
      // Handle legacy :large / :small path suffixes if encountered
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

  function findPhotoImgFromTarget(target) {
    if (!(target instanceof Element)) return null;

    if (target.tagName === 'IMG' && isMediaUrl(target.currentSrc || target.src)) {
      return target;
    }

    const directImg = target.closest('img');
    if (directImg && isMediaUrl(directImg.currentSrc || directImg.src)) {
      return directImg;
    }

    // X often layers a background-image div or transparent overlay over the <img>
    const parent = target.parentElement;
    if (parent) {
      const siblingImg = parent.querySelector('img[src*="pbs.twimg.com/media/"]');
      if (siblingImg) return siblingImg;
    }

    const photoContainer = target.closest('[data-testid="tweetPhoto"]');
    if (photoContainer) {
      const img = photoContainer.querySelector('img[src*="pbs.twimg.com/media/"]');
      if (img) return img;
    }

    return null;
  }

  function getModalImage(target) {
    if (!(target instanceof Element)) return null;

    const dialog = target.closest('[role="dialog"], [aria-modal="true"]');
    const inPhotoRoute = location.pathname.includes('/photo/');
    if (!inPhotoRoute && !dialog) return null;

    // Ignore clicks/scrolls directly on interactive controls (buttons, links, reply sidebar)
    if (target.closest('button, [role="button"], a[href], input, textarea')) {
      return null;
    }

    const direct = findPhotoImgFromTarget(target);
    if (direct) return direct;

    // If pointer is inside the photo stage of a /photo/ modal, resolve the active slide image
    const scope = dialog || document;
    const candidates = scope.querySelectorAll('img[src*="pbs.twimg.com/media/"]');
    if (candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];

    // Pick the visible candidate closest to the viewport center (handles carousel slides)
    const cx = window.innerWidth / 2;
    const cy = window.innerHeight / 2;
    let bestImg = null;
    let bestDist = Infinity;

    for (const img of candidates) {
      const r = img.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) continue;
      const dx = r.left + r.width / 2 - cx;
      const dy = r.top + r.height / 2 - cy;
      const dist = dx * dx + dy * dy;
      if (dist < bestDist) {
        bestDist = dist;
        bestImg = img;
      }
    }

    return bestImg;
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
    // If X rendered a wrapper containing only the background-image div + <img>,
    // transforming the wrapper keeps both aligned before orig loads.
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

  function ensureClippingBypassed(targetEl) {
    let el = targetEl.parentElement;
    let depth = 0;

    while (el && el !== document.body && el !== document.documentElement && depth < 10) {
      const computed = getComputedStyle(el);
      const clipsOverflow =
        computed.overflow !== 'visible' ||
        computed.overflowX !== 'visible' ||
        computed.overflowY !== 'visible';
      const hasContain = computed.contain && computed.contain !== 'none';
      const hasClipPath = computed.clipPath && computed.clipPath !== 'none';

      if (clipsOverflow || hasContain || hasClipPath) {
        saveInlineStyle(el, ['overflow', 'overflowX', 'overflowY', 'contain', 'clipPath']);
        if (clipsOverflow) {
          el.style.overflow = 'visible';
        }
        if (hasContain) {
          el.style.contain = 'none';
        }
        if (hasClipPath) {
          el.style.clipPath = 'none';
        }
      }

      if (el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true') {
        break;
      }
      el = el.parentElement;
      depth += 1;
    }

    // Elevate the zoomed image above X's Theater-mode sidebar and modal chrome
    saveInlineStyle(targetEl, ['position', 'zIndex', 'willChange', 'transformOrigin', 'transform', 'cursor']);
    if (getComputedStyle(targetEl).position === 'static') {
      targetEl.style.position = 'relative';
    }
    targetEl.style.zIndex = '9999';
    targetEl.style.willChange = 'transform';
    targetEl.style.transformOrigin = 'center center';
  }

  function revealCrispImg(img, bgEl) {
    // Ensure the upgraded <img> is actually visible (X sets opacity: 0 on .css-9pa8cd)
    // and hide the low-res background-image placeholder to prevent double rendering.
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
      updateHud();
      return;
    }

    origStatus.set(img, 'loading');
    updateHud();

    const preloader = new Image();
    preloader.decoding = 'async';

    preloader.onload = () => {
      img.removeAttribute('srcset');
      img.src = origUrl;
      origStatus.set(img, 'loaded');

      if (activeImg === img && scale > 1) {
        revealCrispImg(img, bgEl);
        updateHud();
      }
    };

    preloader.onerror = () => {
      origStatus.set(img, 'error');
      if (activeImg === img) updateHud();
    };

    preloader.src = origUrl;
  }

  function ensureHud() {
    if (hudRoot && hudRoot.isConnected) return;

    hudRoot = document.createElement('div');
    hudRoot.id = 'x-photo-zoom-hud';
    Object.assign(hudRoot.style, {
      position: 'fixed',
      right: '20px',
      bottom: '20px',
      zIndex: '2147483647',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      padding: '6px 11px',
      borderRadius: '9999px',
      background: 'rgba(15, 20, 25, 0.84)',
      backdropFilter: 'blur(8px)',
      WebkitBackdropFilter: 'blur(8px)',
      border: '1px solid rgba(255, 255, 255, 0.14)',
      boxShadow: '0 4px 16px rgba(0, 0, 0, 0.35)',
      color: '#eff3f4',
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
      fontSize: '12px',
      fontWeight: '600',
      lineHeight: '1',
      fontVariantNumeric: 'tabular-nums',
      letterSpacing: '0.01em',
      pointerEvents: 'none',
      opacity: '0',
      transform: 'translateY(4px)',
      transition: 'opacity 160ms ease, transform 160ms ease',
      userSelect: 'none'
    });

    hudLabel = document.createElement('span');

    hudResetBtn = document.createElement('button');
    hudResetBtn.type = 'button';
    hudResetBtn.textContent = 'Reset';
    Object.assign(hudResetBtn.style, {
      all: 'unset',
      cursor: 'pointer',
      pointerEvents: 'auto',
      padding: '2px 7px',
      borderRadius: '9999px',
      background: 'rgba(255, 255, 255, 0.14)',
      color: '#ffffff',
      fontSize: '11px',
      fontWeight: '600',
      lineHeight: '1.3'
    });

    hudResetBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      resetZoom();
    });

    hudRoot.append(hudLabel, hudResetBtn);
    document.body.appendChild(hudRoot);
  }

  function hideHud() {
    if (!hudRoot) return;
    clearTimeout(hudHideTimer);
    hudRoot.style.opacity = '0';
    hudRoot.style.transform = 'translateY(4px)';
    hudResetBtn.style.pointerEvents = 'none';
  }

  function updateHud() {
    if (!activeImg || scale <= 1) {
      hideHud();
      return;
    }

    ensureHud();
    const pct = Math.round(scale * 100);
    const status = origStatus.get(activeImg);
    const suffix =
      status === 'loaded'
        ? 'ORIG'
        : status === 'loading'
          ? 'Loading ORIG\u2026'
          : status === 'error'
            ? 'PREVIEW'
            : '';

    hudLabel.textContent = suffix ? `${pct}% \u00b7 ${suffix}` : `${pct}%`;
    hudRoot.style.opacity = '1';
    hudRoot.style.transform = 'translateY(0)';
    hudResetBtn.style.pointerEvents = 'auto';

    clearTimeout(hudHideTimer);
    // Keep HUD visible while ORIG is still loading; fade out after inactivity once settled
    if (status !== 'loading') {
      hudHideTimer = setTimeout(hideHud, HUD_HIDE_DELAY_MS);
    }
  }

  function flushTransform(animate = false) {
    rafId = 0;
    if (!activeTargetEl) return;

    if (scale <= 1) {
      activeTargetEl.style.transform = '';
      activeTargetEl.style.cursor = '';
      return;
    }

    ensureClippingBypassed(activeTargetEl);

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

    activeTargetEl.style.transform = `translate3d(${panX.toFixed(2)}px, ${panY.toFixed(2)}px, 0) scale(${scale.toFixed(4)})`;
    activeTargetEl.style.cursor = isDragging ? 'grabbing' : 'grab';
    updateHud();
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
      return;
    }
    if (activeImg) {
      resetZoom();
    }
    activeImg = img;
    activeBgEl = findBackgroundSibling(img);
    activeTargetEl = resolveTransformTarget(img, activeBgEl);
    activePath = location.pathname;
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
    panX = 0;
    panY = 0;
    isDragging = false;

    restoreAllSavedStyles();
    activeImg = null;
    activeTargetEl = null;
    activeBgEl = null;
    activePath = '';
    hideHud();
  }

  function checkActiveStateIntegrity() {
    if (!activeImg) return;
    if (!activeImg.isConnected || (activePath && location.pathname !== activePath)) {
      resetZoom();
    }
  }

  function normalizeWheelDeltaY(e) {
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16; // DOM_DELTA_LINE
    else if (e.deltaMode === 2) dy *= 400; // DOM_DELTA_PAGE
    return dy;
  }

  // 1. Scroll wheel & trackpad pinch: smooth cursor-centered zoom (1x -> 20x)
  window.addEventListener(
    'wheel',
    (e) => {
      checkActiveStateIntegrity();
      const img = getModalImage(e.target);
      if (!img) return;

      e.preventDefault();
      e.stopPropagation();

      activateImage(img);
      upgradeToOrig(img, activeBgEl);

      const dy = normalizeWheelDeltaY(e);
      if (dy === 0) return;

      const factor = e.ctrlKey
        ? Math.exp(-clamp(dy, -80, 80) * 0.012) // Trackpad pinch
        : Math.exp(-clamp(dy, -150, 150) * 0.0022); // Mouse wheel / two-finger scroll

      let nextScale = clamp(scale * factor, MIN_SCALE, MAX_SCALE);
      if (dy > 0 && nextScale < 1.02) {
        nextScale = 1;
      }

      if (nextScale === 1) {
        resetZoom();
        return;
      }

      const rect = activeTargetEl.getBoundingClientRect();
      const offsetX = e.clientX - (rect.left + rect.width / 2);
      const offsetY = e.clientY - (rect.top + rect.height / 2);
      const ratio = nextScale / scale;

      panX -= offsetX * (ratio - 1);
      panY -= offsetY * (ratio - 1);
      scale = nextScale;

      scheduleTransform(false);
    },
    { passive: false, capture: true }
  );

  // 2. Double-click: smart zoom for tall narrow screenshots, 2.5x cursor-centered for standard images
  window.addEventListener(
    'dblclick',
    (e) => {
      checkActiveStateIntegrity();
      const img = getModalImage(e.target);
      if (!img) return;

      e.preventDefault();
      e.stopPropagation();

      activateImage(img);
      upgradeToOrig(img, activeBgEl);

      if (scale > 1) {
        resetZoom();
        return;
      }

      const rect = activeTargetEl.getBoundingClientRect();
      const natW = img.naturalWidth || rect.width;
      const natH = img.naturalHeight || rect.height;
      const aspect = natW > 0 ? natH / natW : 1;

      if (aspect > TALL_ASPECT_RATIO && rect.width > 0) {
        // Ultra-tall narrow image: scale to readable width (1:1 natural width or ~80% viewport)
        const targetWidth = Math.min(natW, window.innerWidth * 0.8);
        const smartScale = clamp(targetWidth / rect.width, 2, 10);

        const offsetY = e.clientY - (rect.top + rect.height / 2);
        const zoomedHalfH = (rect.height * smartScale) / 2;
        const baseCenterY = rect.top + rect.height / 2;
        // Desired pan aligns clicked Y under cursor, clamped so top/bottom stay in bounds
        const rawPanY = -offsetY * (smartScale - 1);
        const maxPanY = Math.max(0, zoomedHalfH - baseCenterY + 24);
        const minPanY = Math.min(0, window.innerHeight - baseCenterY - zoomedHalfH - 24);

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

      // Prevent browser autoscroll when middle-clicking a photo to open orig in a new tab
      if (e.button === 1 && !e.altKey && !e.ctrlKey && !e.metaKey) {
        const photoImg = findPhotoImgFromTarget(e.target);
        if (photoImg && (location.pathname.includes('/photo/') || e.target.closest('[role="dialog"], [aria-modal="true"]'))) {
          e.preventDefault();
        }
        return;
      }

      if (e.button !== 0 || e.altKey || scale <= 1) return;
      const img = getModalImage(e.target);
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
      if (!isDragging || !activeTargetEl) return;

      const dx = e.clientX - dragStartClientX;
      const dy = e.clientY - dragStartClientY;

      if (!didDrag && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        didDrag = true;
      }

      panX = dragStartPanX + dx;
      panY = dragStartPanY + dy;
      scheduleTransform(false);
    },
    true
  );

  window.addEventListener(
    'mouseup',
    () => {
      if (!isDragging) return;
      isDragging = false;
      if (activeTargetEl) scheduleTransform(false);

      // Safety fallback in case mouseup occurred outside the modal and no click event fires
      if (didDrag) {
        clearTimeout(didDragResetTimer);
        didDragResetTimer = setTimeout(() => {
          didDrag = false;
        }, 120);
      }
    },
    true
  );

  // 4. Quick-open name=orig (Alt + Click anywhere, or Middle-Click in modal) & post-drag click suppression
  window.addEventListener(
    'click',
    (e) => {
      // Suppress X's click-to-close backdrop handler after a pan drag
      if (didDrag) {
        clearTimeout(didDragResetTimer);
        didDrag = false;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }

      // Alt + Left-Click any timeline or modal photo -> open name=orig in a new tab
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

      // If zoomed in and user clicks a carousel arrow, close button, or backdrop, reset cleanly
      if (activeImg && (!hudRoot || !hudRoot.contains(e.target))) {
        const clickedControl =
          e.target instanceof Element &&
          Boolean(e.target.closest('button, [role="button"]'));
        if (clickedControl) {
          resetZoom();
        } else {
          // One-shot check next frame in case X's SPA navigated or closed the modal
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
        location.pathname.includes('/photo/') ||
        (e.target instanceof Element && Boolean(e.target.closest('[role="dialog"], [aria-modal="true"]')));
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

  // 5. Keyboard & navigation state resets
  window.addEventListener(
    'keydown',
    (e) => {
      if (!activeImg) return;
      if (isEditableTarget(e.target)) return;

      if (e.key === '0' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        resetZoom();
        return;
      }

      if (e.key === 'Escape' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        resetZoom();
      }
    },
    true
  );

  window.addEventListener('popstate', resetZoom);
  window.addEventListener('hashchange', resetZoom);
  window.addEventListener('resize', () => {
    if (activeImg) checkActiveStateIntegrity();
  });
})();
