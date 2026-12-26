import { hearBack } from './lib/back-button';

// Next.js runs this before it adds listeners of its own.
window.addEventListener('popstate', hearBack);
