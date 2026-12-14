const base = {
  width: 16,
  height: 16,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.4,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};

export const TodayIcon = () => (
  <svg {...base}>
    <rect x="2" y="2.5" width="12" height="11" rx="2.5" />
    <path d="M5 7.8l2 2 4-4" />
  </svg>
);

export const NotesIcon = () => (
  <svg {...base}>
    <rect x="3" y="1.5" width="10" height="13" rx="2" />
    <path d="M5.5 5h5M5.5 8h5M5.5 11h3" />
  </svg>
);

export const CanvasIcon = () => (
  <svg {...base}>
    <rect x="1.5" y="2" width="13" height="12" rx="2.5" />
    <path d="M4.5 5.5h7M4.5 8.5h3M9.5 8.5h2v3h-2zM4.5 11.5h3" />
  </svg>
);

export const DiffIcon = () => (
  <svg {...base}>
    <path d="M5 2.5v5M2.5 5h5M9 11h4.5" />
    <rect x="1.5" y="1.5" width="13" height="13" rx="2.5" strokeOpacity=".55" />
  </svg>
);

export const SearchIcon = () => (
  <svg {...base}>
    <circle cx="7" cy="7" r="4.5" />
    <path d="M10.5 10.5l3 3" />
  </svg>
);
