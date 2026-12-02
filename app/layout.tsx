import type { Metadata } from 'next';
import { LaunchIntro } from '@/components/launch-intro';
import { introScript } from '@/lib/launch-intro';
import './globals.css';

export const metadata: Metadata = { title: 'Market Chat' };

// sheet: the symbol screen opened from the chat (app/@sheet), drawn over the chat page.
export default function RootLayout({ children, sheet }: { children: React.ReactNode; sheet: React.ReactNode }) {
  return (
    // The head script sets data-intro on <html> before hydration.
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: introScript }} />
      </head>
      <body className="min-h-dvh antialiased">
        <LaunchIntro />
        {children}
        {sheet}
      </body>
    </html>
  );
}
