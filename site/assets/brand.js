import { bindSvgReplayOnPointerEnter, replaySvgAnimations } from '../../src/client/ui/animation.ts';

// Shared geometry for the website, film and original demonstration scenes.
export function mascotMarkup(id, fill = 'none', animated = false) {
  const part = animated ? 'lr-brand' : 'mascot';
  return `<g fill="none" stroke="currentColor" stroke-width="2.45" stroke-linecap="round" stroke-linejoin="round">
    <g class="${part}-shell"><rect${animated ? ' class="lr-brand-frame"' : ''} pathLength="1" x="3.6" y="7.8" width="24.8" height="18.2" rx="5.4" fill="${fill}"/>
      ${animated ? '<g class="lr-brand-antenna-motion">' : ''}<path class="${part}-antenna" pathLength="1" d="M10.4 3.6 16 7.8 21.6 3.6"/>${animated ? '</g>' : ''}
      <path class="${part}-feet" pathLength="1" d="M9.8 29.2 12 26m10.2 3.2L20 26"/></g>
    <g id="${id}-eyes" class="${part}-face">
      <circle cx="11.4" cy="17.5" r="1.85" fill="currentColor" stroke="none"/>
      <circle id="${id}-open" class="${part}-eye-open" cx="20.6" cy="17.5" r="1.85" fill="currentColor" stroke="none" opacity="0"/>
      <path id="${id}-wink" class="${part}-eye-wink" pathLength="1" d="M18.4 17.9c1.3-1.85 3.5-1.85 4.8 0"/>
    </g>
    <g id="${id}-sparkles" class="${part}-sparkles" stroke="#d7982b" stroke-width="1.2" fill="#f4c14d" opacity="0">
      <path d="m26.5 6.5 .75 1.75 1.75.75-1.75.75-.75 1.75-.75-1.75-1.75-.75 1.75-.75.75-1.75Z"/>
      <path d="m27.2 12.2 .45 1.05 1.05.45-1.05.45-.45 1.05-.45-1.05-1.05-.45 1.05-.45.45-1.05Z"/>
    </g></g>`;
}

export function brandMarkup(id) {
  return `<svg class="mascot lr-brand-mark is-once is-drawing" viewBox="0 0 32 32" aria-hidden="true">${mascotMarkup(id, 'none', true)}</svg><span>Piik<span class="identity-dot">.</span></span>`;
}

export function bindBrandMotion(graphic) {
  const feet = graphic.querySelector('.lr-brand-feet');
  const finishDrawing = event => {
    if (event.animationName === 'lr-brand-draw') graphic.classList.remove('is-drawing');
  };
  feet.addEventListener('animationend', finishDrawing);
  const beginDrawing = () => {
    graphic.classList.add('is-drawing');
    // Commit the hidden gesture before restarting the drawing timeline.
    void graphic.getBoundingClientRect();
  };
  const stopReplay = bindSvgReplayOnPointerEnter(graphic, beginDrawing);
  // SSR may finish drawing before hydration attaches the completion listener.
  beginDrawing();
  replaySvgAnimations(graphic);
  return () => {
    feet.removeEventListener('animationend', finishDrawing);
    stopReplay();
  };
}

export function mountBrands() {
  document.querySelectorAll('[data-brand]').forEach((link, index) => {
    link.innerHTML = brandMarkup(`brand-${index}`);
    bindBrandMotion(link.querySelector('.lr-brand-mark'));
  });
}
