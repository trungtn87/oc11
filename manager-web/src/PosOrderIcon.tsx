const paths = {
  reload: "M3 4v6h6M3.3 10a9 9 0 1 1 2 8",
  time: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  pin: "M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  receipt: "M5 3v18l3.5-2L12 21l3.5-2 3.5 2V3l-3.5 2L12 3 8.5 5 5 3ZM9 10h6m-6 4h5",
  chef: "M6 14a5 5 0 1 1 2.5-9 4 4 0 0 1 7 0A5 5 0 1 1 18 14v7H6ZM6 17h12",
  edit: "M12 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7M10 11l9-9 3 3-9 9-4 1Z",
  close: "M6 6l12 12M6 18 18 6",
  save: "M4 3h13l4 4v13a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM8 3v6h8V3M7 21v-8h10v8",
  wallet: "M20 8V6H5a2 2 0 0 1 0-4h13v4M3 4v14a2 2 0 0 0 2 2h15v-5M21 10h-5a2.5 2.5 0 0 0 0 5h5Z",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5 5",
};

type OrderIconProps = {
  name: keyof typeof paths;
  size?: number;
};

export default function PosOrderIcon({ name, size = 18 }: OrderIconProps) {
  return (
    <svg
      className="pos-order-icon"
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}
