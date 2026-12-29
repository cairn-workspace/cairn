import { brandImages } from './site-icons.mjs';

// Each slip is drawn at the angle of the string that carries it.
function slip(id, x, y, angle) {
  return `<g transform="translate(${x} ${y}) rotate(${angle})">
    <g class="slip ${id}">
      <path fill="currentColor" d="M-31-31 39-32 39 27 27 42-31 40Z"/>
      <path fill="var(--card)" d="M-36-37Q-8-35 35-38L34 23 20 36-36 35Q-34 0-36-37Z"/>
      <path fill="var(--marker)" d="M20 36 19 22 34 23Z"/>
      <path stroke-width="1.8" d="M-23 23l22 1m6-1 5 1"/>
      <svg x="-19" y="-26" width="38" height="38" viewBox="0 0 24 24" stroke="none">${brandImages(id)}</svg>
    </g>
  </g>`;
}

function keyboard() {
  const keys = Array.from({ length: 4 }, (_, row) => {
    const cols = row === 3 ? [1, 1, 6, 1, 1, 1] : [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1];
    let x = 0;
    return cols
      .map((span, i) => {
        const w = 16 * span - 3;
        const accent = span > 1 || (row === 0 && i === 0) || (row === 2 && i === 10);
        const key = `<path fill="var(--${accent ? 'marker' : 'card'})" transform="translate(${x} ${row * 10})" d="M0 0h${w}v7H0Z"/>`;
        x += 16;
        return key;
      })
      .join('');
  }).join('');
  return `<g transform="rotate(-3 253 412)">
    <path fill="var(--muted)" d="M141 429 173 386 367 388 368 399 341 445 141 441Z"/>
    <path fill="var(--card)" d="M141 429 169 385 367 388 337 432Z"/>
    <path stroke-width="1.8" d="M337 433v9M152 436h35"/>
    <g transform="matrix(1 .016 -.64 .95 178 389)" stroke-width="1.8">${keys}</g>
  </g>`;
}

export function renderDesk() {
  return `<svg class="workbench" aria-hidden="true" viewBox="0 0 640 490" fill="none" stroke="currentColor" stroke-width="3.3" stroke-linejoin="round" stroke-linecap="round">
    <defs>
      <pattern id="desk-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(34)">
        <path d="M0 0V6" stroke="currentColor" stroke-width="1.9"/>
      </pattern>
      <pattern id="desk-print" width="7" height="7" patternUnits="userSpaceOnUse">
        <circle cx="3" cy="3" r="1.25" stroke="none" fill="var(--pen)"/>
      </pattern>
      <g id="desk-coffee">
        <path d="M34 28C15 6 51 4 37-12M53 23Q46 17 54 8" stroke="var(--pen)" stroke-width="3.3"/>
        <path fill="var(--card)" d="M13 53C-13 40-5 89 19 80L18 70C6 74 2 55 14 62Z"/>
        <path fill="var(--card)" d="M10 43Q12 80 20 93Q46 103 69 92Q77 65 76 42Z"/>
        <path fill="currentColor" d="M10 43C8 30 77 30 76 42C76 54 12 56 10 43Z"/>
        <path d="M18 43Q35 36 67 41" stroke="var(--background)" stroke-width="2"/>
        <path d="M43 84C21 69 39 57 44 68C52 55 67 71 43 84Z" fill="var(--pen)" stroke="none"/>
        <path stroke-width="1.8" d="M25 88l-5-26m9 27-2-8"/>
      </g>
      <g id="desk-fern">
        <path fill="var(--card)" d="M40 80Q28 47 3 47Q6 78 40 80ZM42 77Q37 21 59 4Q80 41 42 77ZM47 81Q56 50 88 45Q85 64 47 81Z"/>
        <path fill="var(--marker)" d="M40 78Q7 46 16 15Q40 24 40 78Z"/>
        <path stroke-width="1.8" d="M53 30 42 83 24 36M17 59l24 25 32-28"/>
        <path fill="var(--card)" d="M16 84 24 127Q46 133 66 126L74 84Z"/>
        <path fill="url(#desk-hatch)" d="M17 88 26 126 37 128 30 88Z"/>
        <path fill="var(--marker)" d="M12 79Q45 76 78 79L76 91 13 92Z"/>
      </g>
      <path id="desk-star" d="M0-15Q2-2 12 0Q2 2 0 14Q-2 3-12 0Q-3-1 0-15Z"/>
    </defs>
    <path fill="url(#desk-print)" stroke="none" opacity=".24" d="M60 320Q42 169 175 128T385 95Q551 85 559 258T377 390Q68 419 60 320"/>
    <path fill="var(--marker)" stroke="none" d="M40 391Q200 359 534 373C650 383 617 414 490 427Q175 470 69 435Q-29 403 40 391Z"/>
    <path stroke-width="1.8" d="M16 390 124 382M485 366l131-4m-8 13h-24M49 430l61-2m376 5 56-3m8 0h11M201 463l97 1"/>
    <path class="route" d="M129 252C-48 217 72 106 129 116C247 140 154 21 233 40S301 68 335 53Q395 22 454 61C548 126 435 240 535 211Q564 190 574 190"/>
    <g stroke="var(--pen)" stroke-width="3">
      <path d="M54 221 42 205 34 224M200 48 211 38 199 30M485 143 498 156 510 141"/>
      <path d="M139 207l-23-9m32-4-13-21m-3 50-18 3M408 90l13-26m0 34 21-11" stroke-width="4"/>
    </g>
    <use href="#desk-star" transform="translate(60 172) scale(.7)"/>
    <use href="#desk-star" transform="translate(255 90) scale(.66)" fill="var(--pen)" stroke="var(--pen)"/>
    <use href="#desk-star" transform="translate(570 111) scale(.92)"/>
    <use href="#desk-star" transform="translate(490 237) scale(.58)" fill="var(--pen)" stroke="var(--pen)"/>
    <g class="airmail">
      <path fill="var(--marker)" d="M462 54 547 15 518 87 500 63 483 77 482 59Z"/>
      <path d="M482 59 547 15 500 63M483 77l9-19" stroke-width="2.6"/>
    </g>
    ${slip('claude', 110, 109, -14)}
    ${slip('codex', 327, 56, 9)}
    ${slip('cursor', 553, 199, 13)}
    <g>
      <use href="#desk-fern" transform="translate(497 256) rotate(-2) scale(.91)"/>
      <path fill="currentColor" d="M181 342 182 369 368 375 443 344 442 325Z"/>
      <path fill="var(--muted)" d="M174 332 177 364 367 369 441 339 438 318Z"/>
      <path fill="var(--marker)" d="M153 169Q153 154 172 148L246 116Q254 113 266 113L432 107Q451 107 452 129L462 305Q463 322 448 328L384 354Z"/>
      <path fill="url(#desk-hatch)" d="M386 153 444 112Q450 115 452 129L462 305Q463 322 448 328L384 354Z"/>
      <path fill="var(--card)" d="M151 169Q149 148 169 147L365 135Q388 134 390 158L396 333Q397 355 376 355L178 349Q158 348 157 328Z"/>
      <path d="M385 142 439 111M174 357l189 6m11-2 53-21" stroke-width="2"/>
      <path fill="var(--muted)" d="M168 182Q167 164 186 163L354 153Q374 152 375 177L376 278Q376 297 357 297L193 295Q174 295 173 278Z"/>
      <path fill="var(--foreground)" d="M183 188Q185 174 199 173L341 165Q363 163 364 184L365 268Q365 286 344 286L206 284Q187 284 186 266Z"/>
      <path d="M195 203l18-19m-17 31 30-31M342 274l11-10" stroke="var(--card)" stroke-width="2.6" opacity=".34"/>
      <g class="desk-face">
        <g class="desk-eyes" fill="var(--card)" stroke="none">
          <rect x="230" y="202" width="14" height="32" rx="7"/>
          <rect class="wink" x="294" y="200" width="14" height="32" rx="7"/>
          <path class="wink-line" d="M310 207 294 216 310 224" stroke="var(--card)" stroke-width="6" fill="none"/>
        </g>
        <path d="M251 243Q269 263 286 242" stroke="var(--card)" stroke-width="5.5"/>
        <path d="M219 238l-4 7m13-7-4 7m86-10-4 7m13-7-4 7" stroke="var(--pen)" stroke-width="4"/>
      </g>
      <path d="M300 317 369 317" stroke-width="7"/>
      <path d="M322 333h43" stroke-width="2"/>
      <circle cx="192" cy="320" r="8" fill="var(--pen)"/>
      <path stroke-width="1.8" d="M213 316v9m6-9v9m6-9v9m6-9v9m6-9v9"/>
      <path d="M410 264l35-15m-35 26 35-15m-35 26 35-15m-35 26 35-15m-34 26 35-15" stroke-width="5"/>
      <path fill="var(--marker)" d="M404 183l30-19 3 33-31 18Z"/>
      <path d="M412 193l6 4 12-22" stroke="var(--pen)" stroke-width="4"/>
      <path d="M158 307C124 307 152 363 131 373Q123 385 166 399M438 325C473 322 450 368 483 374S515 410 468 407" stroke-width="4"/>
      <path fill="url(#desk-hatch)" d="M392 425Q394 398 439 398Q479 396 464 422Q454 434 392 425Z"/>
      <path fill="var(--card)" d="M394 417Q405 390 441 389Q459 389 465 405C474 429 386 431 394 417Z"/>
      <path stroke-width="1.8" d="M411 399Q434 397 441 419M435 390l-7 11"/>
      <use href="#desk-coffee" transform="translate(36 292) rotate(-7 40 70) scale(1.15)"/>
      ${keyboard()}
    </g>
  </svg>`;
}
