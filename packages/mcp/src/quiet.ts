// Over stdio, standard output carries the MCP conversation and nothing else.
// Import this before anything that might print: it sends ordinary console
// output to standard error.

console.log = console.info = console.debug = (...args: unknown[]) => console.error(...args);
