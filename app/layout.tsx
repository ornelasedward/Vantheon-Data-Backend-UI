import type { Metadata } from 'next';
import { LaunchIntro } from '@/components/launch-intro';
import { introScript } from '@/lib/launch-intro';
import './globals.css';

export const metadata: Metadata = { title: 'Market Chat' };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    // The head script sets data-intro on <html> before hydration.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: introScript }} />
      </head>
      <body className="min-h-dvh antialiased">
        <LaunchIntro />
        {children}
      </body>
    </html>
  );
}
