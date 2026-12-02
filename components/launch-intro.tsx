import { LogoMark } from '@/components/logo-mark';

// Launch intro: the mark draws itself on black, then shrinks onto the header mark. Pure CSS
// (app/globals.css); it overlays the page without gating it, so the chat mounts and fetches underneath.
export function LaunchIntro() {
  return (
    <div aria-hidden="true" className="launch-intro pointer-events-none fixed inset-0 z-50">
      <div className="launch-intro-backdrop absolute inset-0 bg-black" />
      {/* Same box as the chat header, so the mark comes to rest exactly on the header mark. */}
      <div className="relative mx-auto flex h-12 max-w-md items-center px-4">
        <LogoMark draw className="launch-intro-mark size-5 text-accent" />
      </div>
    </div>
  );
}
