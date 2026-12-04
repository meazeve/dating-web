// Replay the sample transcript with the same typing/reading rhythm as the app's
// useTranscriptPlayback. No requests or generated reasoning are involved.
(() => {
  let playback;

  function createPlayback(phone) {
    const chat = phone.querySelector('.dialogue-chat');
    const messages = [...chat.querySelectorAll('.chat-message')];
    const state = phone.querySelector('[data-dialogue-state]');
    const skip = phone.querySelector('[data-dialogue-skip]');
    const button = phone.querySelector('.dialogue-footer .btn');
    let timer, typing, count = 0, revision = 0, disposed = false, followLatest = true, lastScrollTop = 0;

    function stop() { clearTimeout(timer); timer = undefined; revision++; }
    function removeTyping() { typing?.remove(); typing = undefined; }
    function updateControls() {
      const playing = count < messages.length;
      state.textContent = playing ? '交流中' : '对话结束';
      state.parentElement.classList.toggle('playing', playing);
      skip.hidden = !playing;
      button.disabled = playing;
      button.textContent = playing ? '正在听听彼此的期待…' : '认识真实的对方';
    }
    function follow() {
      if (!followLatest) return;
      chat.scrollTop = chat.scrollHeight;
      lastScrollTop = chat.scrollTop;
    }
    function onScroll() {
      const top = chat.scrollTop;
      if (top < lastScrollTop - 12) followLatest = false;
      if (chat.scrollHeight - chat.clientHeight - top < 16) followLatest = true;
      lastScrollTop = top;
    }
    function nextMessage() {
      if (disposed || document.hidden || !phone.isConnected || count >= messages.length) return;
      removeTyping();
      const message = messages[count];
      const length = Array.from(message.querySelector('.chat-bubble').textContent.replace(/\s/g, '')).length;
      const currentRevision = revision;
      typing = document.createElement('div');
      typing.className = `chat-message dialogue-typing${message.classList.contains('right') ? ' right' : ''}`;
      typing.setAttribute('role', 'status');
      typing.setAttribute('aria-label', `${message.querySelector('.speaker').textContent}正在输入`);
      typing.append(message.querySelector('.speaker').cloneNode(true));
      const dots = document.createElement('div');
      dots.className = 'chat-bubble dialogue-typing-dots';
      dots.setAttribute('aria-hidden', 'true');
      dots.innerHTML = '<i></i><i></i><i></i>';
      typing.append(dots);
      chat.append(typing);
      follow();
      // Keep these two delays aligned with mini/utils/dating-transcript.js.
      timer = setTimeout(() => {
        if (currentRevision !== revision) return;
        timer = undefined;
        if (disposed || document.hidden || !phone.isConnected) return;
        removeTyping();
        message.hidden = false;
        count++;
        window.DesignMotion?.dialogueMessage(message);
        updateControls();
        follow();
        if (count < messages.length) timer = setTimeout(() => {
          if (currentRevision !== revision) return;
          timer = undefined;
          nextMessage();
        }, Math.min(6500, 900 + length * 35));
      }, Math.min(2600, 800 + length * 12));
    }
    function showAll() {
      stop(); removeTyping();
      messages.forEach(message => { message.hidden = false; });
      count = messages.length;
      updateControls(); follow();
    }
    messages.forEach(message => { message.hidden = true; });
    chat.scrollTop = 0;
    chat.addEventListener('scroll', onScroll, { passive: true });
    skip.addEventListener('click', showAll);
    updateControls();
    nextMessage();
    return {
      pause: stop,
      resume() { if (timer === undefined) nextMessage(); },
      destroy() {
        disposed = true;
        showAll();
        chat.removeEventListener('scroll', onScroll);
        skip.removeEventListener('click', showAll);
      }
    };
  }

  function cancel() { playback?.destroy(); playback = undefined; }
  window.DesignDialogue = {
    cancel,
    mount(enabled) {
      cancel();
      const phone = document.querySelector('.preview-stage .phone[data-screen="dialogue"]');
      const query = new URLSearchParams(location.search);
      if (enabled && phone && !query.has('board') && !query.has('shot')) playback = createPlayback(phone);
    },
    pause() { playback?.pause(); },
    resume() { playback?.resume(); }
  };
})();
