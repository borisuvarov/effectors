// The logo: a letter "e" whose arm reaches from the rim to a point of yellow
// in the middle. An effector is the part that acts: the arm is the person who
// does the work, and what it holds is drawn in the colour the site keeps for
// money. Beside it, the name.

/** The mark alone. It takes the colour of the text around it. */
export const Mark = () => (
  <svg className="logo-mark" viewBox="0 0 32 32" aria-hidden="true">
    <path d="M16 16H25.5A9.5 9.5 0 1 0 22.7 22.7" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" />
    <circle cx="16" cy="16" r="3.4" />
  </svg>
);

/** The mark and the name, as the link every page has in its corner. */
export const Logo = ({ href }: { href: string }) => (
  <a className="wordmark" href={href}>
    <Mark />
    effectors
  </a>
);
