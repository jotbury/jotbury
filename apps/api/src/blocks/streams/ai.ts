import { emptySanitizers, type DocStreamSanitizers } from './types.ts';

// Owned by the "ai" build stream: register its node and mark sanitizers here only.
const sanitizers: DocStreamSanitizers = emptySanitizers();
export default sanitizers;
