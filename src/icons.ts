// Minimal hand-drawn stroke icons (24px grid, currentColor).
const i = (d: string) =>
  `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

export const icons = {
  restart: i('<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>'),
  undo: i('<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>'),
  first: i('<path d="m11 17-5-5 5-5"/><path d="m18 17-5-5 5-5"/>'),
  prev: i('<path d="m15 18-6-6 6-6"/>'),
  next: i('<path d="m9 18 6-6-6-6"/>'),
  last: i('<path d="m6 17 5-5-5-5"/><path d="m13 17 5-5-5-5"/>'),
  flip: i('<path d="M7 4v16"/><path d="m3 8 4-4 4 4"/><path d="M17 20V4"/><path d="m21 16-4 4-4-4"/>'),
  settings: i('<path d="M4 6h10"/><path d="M18 6h2"/><circle cx="16" cy="6" r="2"/><path d="M4 12h4"/><path d="M12 12h8"/><circle cx="10" cy="12" r="2"/><path d="M4 18h12"/><path d="M20 18h0"/><circle cx="18" cy="18" r="2"/>'),
  setup: i('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18M15 3v18"/>'),
  info: i('<circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/>'),
  play: i('<path d="M7 5v14l11-7z" fill="currentColor" stroke="none"/>'),
  refresh: i('<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 4v5h-5"/>'),
  deeper: i('<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>'),
  copy: i('<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'),
  eye: i('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
  eraser: i('<path d="m7 21-4-4 10-10 7 7-6 7z"/><path d="M7 21h13"/><path d="m9 11 6 6"/>'),
  close: i('<path d="M18 6 6 18M6 6l12 12"/>'),
};
