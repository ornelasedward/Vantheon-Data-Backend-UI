// Market Chat mark: a speech bubble with a rising price line inside. With `draw`, the strokes
// draw themselves (see `.logo-draw` in app/globals.css).
export function LogoMark({ className, draw = false }: { className?: string; draw?: boolean }) {
  const path = draw ? 'logo-draw' : undefined;
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path className={path} pathLength={100} d="M7 21V17H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3h-7Z" />
      <path className={path} pathLength={100} d="M7 13l3-3 2.5 2 4.5-4.5" />
    </svg>
  );
}
