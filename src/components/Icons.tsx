type P = { size?: number };
const svg = (size: number, children: React.ReactNode, fill = 'none') => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={fill} stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {children}
  </svg>
);
export const Logo = ({ size = 26 }: P) => (
  <svg width={size} height={size} viewBox="0 0 26 26" aria-hidden>
    <g fill="#d4f53c">
      <rect x="1" y="12" width="4" height="12" rx="1.2" />
      <rect x="8" y="8" width="4" height="16" rx="1.2" />
      <rect x="15" y="4" width="4" height="20" rx="1.2" />
      <rect x="22" y="1" width="3" height="11" rx="1.2" />
    </g>
  </svg>
);
export const PlayIcon = ({ size = 18 }: P) => svg(size, <path d="M7 4.5v15l12.5-7.5z" fill="currentColor" stroke="none" />);
export const StopIcon = ({ size = 16 }: P) => svg(size, <rect x="5" y="5" width="14" height="14" rx="1.5" fill="currentColor" stroke="none" />);
export const RecordIcon = ({ size = 18 }: P) => (
  <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
    <circle cx="12" cy="12" r="8" fill="#ec5f4f" />
  </svg>
);
export const PlusIcon = ({ size = 18 }: P) => svg(size, <path d="M12 5v14M5 12h14" />);
export const ChevronRight = ({ size = 16 }: P) => svg(size, <path d="M9 6l6 6-6 6" />);
export const ChevronDown = ({ size = 16 }: P) => svg(size, <path d="M6 9l6 6 6-6" />);
export const RedoIcon = ({ size = 18 }: P) => svg(size, <><path d="M4 12a8 8 0 1 0 2.4-5.7" /><path d="M4 4v4.5h4.5" /></>);
export const SparkleIcon = ({ size = 18 }: P) => svg(size, <path d="M12 3l1.9 5.6L19.5 10.5 13.9 12.4 12 18l-1.9-5.6L4.5 10.5l5.6-1.9z" />);
export const CheckIcon = ({ size = 18 }: P) => svg(size, <path d="M5 12.5l4.5 4.5L19 7.5" />);
