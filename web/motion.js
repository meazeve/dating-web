(() => {
  const preferenceKey = 'match-design-motion';
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const animations = new Set();
  let enabled = true;
  try { enabled = localStorage.getItem(preferenceKey) !== 'off'; } catch (_) {}

  const isStatic = () => {
    const params = new URLSearchParams(location.search);
    return params.has('board') || params.has('shot');
  };
  const isEnabled = () => enabled && !reducedMotion.matches && !isStatic();

  function cancelAnimations() {
    animations.forEach(animation => animation.cancel());
    animations.clear();
  }
  function cancel() {
    window.DesignDialogue?.cancel();
    cancelAnimations();
  }

  function sync() {
    document.body.classList.add('motion-ready');
    document.body.classList.toggle('motion-off', !enabled || reducedMotion.matches);
    document.body.classList.toggle('motion-static', isStatic());
    document.body.classList.toggle('motion-paused', document.hidden);
    document.querySelectorAll('[data-motion-toggle]').forEach(button => {
      button.textContent = reducedMotion.matches ? '已减少动效' : enabled ? '动效开启' : '动效关闭';
      button.setAttribute('aria-pressed', String(isEnabled()));
      button.disabled = reducedMotion.matches;
    });
    document.querySelectorAll('[data-motion-replay]').forEach(button => {
      button.disabled = !isEnabled();
    });
  }

  function animate(element, frames, options = {}) {
    if (!element || !isEnabled() || typeof element.animate !== 'function') return null;
    const animation = element.animate(frames, {
      duration: 360,
      easing: 'cubic-bezier(.22,1,.36,1)',
      fill: 'backwards',
      ...options
    });
    animations.add(animation);
    if (document.hidden) animation.pause();
    animation.finished.then(() => animations.delete(animation), () => animations.delete(animation));
    return animation;
  }

  function appear(elements, { delay = 0, step = 45, distance = 12, duration = 380 } = {}) {
    elements.filter(Boolean).forEach((element, index) => animate(element, [
      { opacity: 0, transform: `translateY(${distance}px)` },
      { opacity: 1, transform: 'translateY(0)' }
    ], { duration, delay: delay + index * step }));
  }

  function enter(phone) {
    if (!phone || !isEnabled()) return;
    const content = phone.querySelector('.phone-content');
    const screen = phone.dataset.screen;
    if (screen === 'login') {
      animate(phone.querySelector('.login-art'), [
        { opacity: 0, transform: 'translateY(18px) scale(.97)' },
        { opacity: 1, transform: 'translateY(0) scale(1)' }
      ], { duration: 620 });
      appear([...phone.querySelectorAll('.login-wordmark,.login-slogan,.login-bottom')], { delay: 110, step: 80, duration: 440 });
    } else if (screen === 'home') {
      appear([...phone.querySelectorAll('.home-visual,.home-start h1,.home-start>p,.home-action')], { step: 75, distance: 13, duration: 460 });
    } else if (screen === 'matching') {
      appear([...phone.querySelectorAll('.matching-heading,.matching-scene,.matching-status,.matching-exit')], { step: 75, distance: 12, duration: 460 });
    } else if (screen === 'dialogue') {
      appear([phone.querySelector('.dialogue-intro')], { distance: 7 });
      appear([phone.querySelector('.dialogue-controls'), phone.querySelector('.dialogue-footer')], { distance: 8 });
    } else if (screen === 'date-success') {
      animate(phone.querySelector('.success-overlay'), [{ opacity: 0 }, { opacity: 1 }], { duration: 180 });
      animate(phone.querySelector('.success-dialog'), [
        { opacity: 0, transform: 'translateY(12px) scale(.95)' },
        { opacity: 1, transform: 'translateY(0) scale(1)' }
      ], { duration: 380, delay: 35 });
    } else {
      const visible = [...content.children].filter(element => !element.classList.contains('success-overlay'));
      const items = visible.length === 1 && visible[0].classList.contains('stack') ? [...visible[0].children] : visible;
      const viewport = content.getBoundingClientRect();
      appear(items.filter(element => element.getBoundingClientRect().top < viewport.bottom).slice(0, 6), { step: 45 });
      appear([...phone.querySelectorAll('.fixed-actions')], { delay: 90, distance: 6, duration: 300 });
    }
  }

  function mount() {
    sync();
    enter(document.querySelector('.preview-stage .phone'));
    window.DesignDialogue?.mount(enabled);
  }

  function replay() {
    if (!isEnabled()) return;
    cancel();
    const phone = document.querySelector('.preview-stage .phone');
    phone?.getAnimations({ subtree: true }).forEach(animation => {
      animation.currentTime = 0;
    });
    enter(phone);
    window.DesignDialogue?.mount(enabled);
  }

  window.DesignMotion = {
    cancel, mount,
    scrollBehavior: () => isEnabled() ? 'smooth' : 'auto',
    dialogueMessage(element) { appear([element], { distance: 7, duration: 240 }); },
    added(element) { appear([element], { distance: 14, duration: 280 }); },
    remove(element, done) {
      const animation = animate(element, [
        { opacity: 1, transform: 'scale(1)' },
        { opacity: 0, transform: 'scale(.985)' }
      ], { duration: 130, easing: 'ease-out' });
      if (animation) animation.finished.then(done, () => { if (element.isConnected) done(); });
      else done();
    }
  };

  document.addEventListener('click', event => {
    if (event.target.closest('[data-motion-toggle]')) {
      enabled = !enabled;
      try { localStorage.setItem(preferenceKey, enabled ? 'on' : 'off'); } catch (_) {}
      cancel();
      sync();
      if (isEnabled()) replay();
      else if (enabled) window.DesignDialogue?.mount(enabled);
    }
    if (event.target.closest('[data-motion-replay]')) replay();
  });
  document.addEventListener('visibilitychange', () => {
    document.body.classList.toggle('motion-paused', document.hidden);
    animations.forEach(animation => document.hidden ? animation.pause() : animation.play());
    if (document.hidden) window.DesignDialogue?.pause();
    else window.DesignDialogue?.resume();
  });
  reducedMotion.addEventListener('change', () => { cancelAnimations(); sync(); });
  sync();
})();
