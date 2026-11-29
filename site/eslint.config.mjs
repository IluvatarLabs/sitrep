// The repository's lint rules, without the site's build output and Docusaurus's generated files.
import { globalIgnores } from 'eslint/config';
import root from '../eslint.config.js';

export default [...root, globalIgnores(['build/', '.docusaurus/'])];
