/**
 * agy-remote core — persistent shell internals (not part of the frozen API).
 */
export { createPersistentShell } from './shell.js';
export type { PersistentShellDeps, ShellFailureClassifier, ShellSpawn } from './shell.js';
export { findMarker, newMarker } from './marker.js';
export type { Marker, MarkerHit } from './marker.js';
