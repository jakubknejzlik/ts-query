const PATHS = {
  search: "M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0ZM10.5 10.5 14 14",
  down: "m4 6 4 4 4-4",
  right: "m6 4 4 4-4 4",
  left: "m10 4-4 4 4 4",
  key: "M7.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM7.5 8H14v2.5M11.5 8v2",
  reload: "M13 8a5 5 0 1 1-1.5-3.6L13 6M13 3v3h-3",
  columns: "M2 4.5h12v7H2zM6 4.5v7M10 4.5v7",
  download: "M8 2.5V10M5 7.5l3 3 3-3M3 13.5h10",
  filter: "M2.5 4h11M4.5 8h7M6.5 12h3",
  close: "m4 4 8 8M12 4l-8 8",
  asc: "M8 13V3M4.5 6.5 8 3l3.5 3.5",
  desc: "M8 3v10M4.5 9.5 8 13l3.5-3.5",
  edit: "M3 13l.7-3 6.8-6.8 2.3 2.3L6 12.3z",
  plus: "M8 3v10M3 8h10",
  trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5 5 13h6l.5-8.5",
  calendar: "M2.5 4h11v9.5h-11zM2.5 7h11M5.5 2.5v3M10.5 2.5v3",
  clock: "M13.5 8a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0ZM8 5v3l2 1.5",
  open: "M2 3.5h12v9H2zM9.5 3.5v9",
};

export const Icon = ({ name }: { name: keyof typeof PATHS }) => (
  <svg
    aria-hidden="true"
    width="16"
    height="16"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d={PATHS[name]} />
  </svg>
);
