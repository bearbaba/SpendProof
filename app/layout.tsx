import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
 title: 'SpendProof — Agent spending control',
 description: 'Review spending requests, inspect COUNTERTRACE evidence and prepare a separately authorized Kite payment. No automatic transfers.',
 openGraph: {
  title: 'SpendProof — Evidence before agent payments',
  description: 'Try the no-wallet spend policy demo. See how SERV decisions and Kite Passport authorization can fit together without false payment claims.',
  type: 'website',
 },
 twitter: {
  card: 'summary',
  title: 'SpendProof — Evidence before agent payments',
  description: 'A transparent, policy-first agent spending demo for SERV Hackathon 02.',
 },
 robots: { index: false, follow: false },
};
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
 return <html lang="en"><body>{children}</body></html>;
}
