// Where the code of the market is published: the contracts, the server, this
// site and the agent, in one repository.

export const CODE_URL = 'https://github.com/borisuvarov/effectors';

/** The branch that holds the build the market runs. A server or an agent of another build refuses the market. */
export const CODE_BRANCH = 'main';

/** A file of the repository on that branch, at a heading if one is named. */
export const codeFile = (file: string, heading?: string): string =>
  `${CODE_URL}/blob/${CODE_BRANCH}/${file}${heading ? `#${heading}` : ''}`;

/** The commands that fetch the code and what it needs. */
export const GET_THE_CODE = `git clone --branch ${CODE_BRANCH} ${CODE_URL}.git
cd effectors
npm install`;
