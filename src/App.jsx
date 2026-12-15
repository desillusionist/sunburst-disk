import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { ArrowDown, ArrowUp, ChevronLeft, ChevronRight, ChevronDown, PanelRight, PanelRightClose, RefreshCw, Folder, FileText, Trash2, X, RotateCcw, Copy, Eye, Maximize2, Minimize2, Sparkles, List, ListFilter } from 'lucide-react';
import SunburstChart from './components/SunburstChart';
import DetailsSidebar from './components/DetailsSidebar';
import DebugDownbar from './components/DebugDownbar';
import { getRiskInfo, canCollect, canCloudBasket } from './lib/risk';
import { recomputeAncestorSizes, nodeSizeLabel, isAvailableOffline, isAvailableOnline, googleDriveTrashUrl, cloudProviderLabel, cloudRecoveryCopy } from './lib/cloudTree';
import { completionFor, historySuggestion } from './lib/terminalComplete';
import { loadTerminalHistory, saveTerminalHistory, terminalHistoryStorage } from './lib/terminalHistory';
import { recordPerfEvent, recordPerfInstant } from './debug/perfTelemetry';
import shortcutGuideText from './Sunburst-Disk-Ask-Siri-Shortcut-Guide.txt?raw';

// The "fit to panel" glyph for the Terminal's expand control.
function AspectRatioIcon({ size = 13 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M2 4h20v16H2V4zm2 14h16V6H4v12zM8 8h2v2H8v2H6V8h2zm8 8h-2v-2h2v-2h2v4h-2z"
        fill="currentColor"
      />
    </svg>
  );
}

// macOS Finder uses decimal gigabytes (1000^3) for disk and application display:
function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1000;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(Math.max(1, bytes)) / Math.log(k));
  const val = (bytes / Math.pow(k, i));
  return (val >= 100 ? val.toFixed(0) : val.toFixed(1)) + ' ' + sizes[i];
}

function normalizeAssistantOutput(text, mode) {
  const source = String(text || '').trim();
  if (mode !== 'bullets' || !source) return source;
  const lines = source.split(/\r?\n/);
  const output = [];
  for (const line of lines) {
    const cleaned = line
      .replace(/^\s*(?:[-*•‣◦]|\d+[.)])\s+/, '')
      .replace(/^\s*#+\s*/, '')
      .replace(/\*\*/g, '')
      .trim();
    if (!cleaned) {
      if (output.length && output[output.length - 1] !== '') output.push('');
      continue;
    }
    output.push(`• ${cleaned}`);
    output.push('');
  }
  while (output[output.length - 1] === '') output.pop();
  return output.join('\n');
}

const COLOR_MAP = {
  Users: '#eab308',         // Yellow
  System: '#22c55e',        // Green
  Applications: '#06b6d4',  // Cyan/Light Blue
  Library: '#3b82f6',       // Blue
  private: '#8b5cf6',       // Purple
  opt: '#a855f7',           // Purple
  Volumes: '#6366f1',       // Indigo
  usr: '#ec4899',           // Pink
  'smaller objects...': '#52525b',
  'hidden space...': '#7e22ce' // Dark Purple
};
const RING_COLORS = ['#eab308','#22c55e','#06b6d4','#3b82f6','#8b5cf6','#ec4899','#f97316','#14b8a6','#6366f1'];

// Theme registry. `classic` is the base skin and keeps the full colour palette;
// every other theme is a monochrome phosphor skin (its class is `theme-<id>` and
// its accent drives the sunburst, the legend dots and the Dock progress bar).
// Amber and LCD adapt the cassette-futurism reference: an amber CRT and a
// handheld LCD, both dark so every existing surface stays legible.
const THEMES = [
  { id: 'classic', label: 'Classic', accent: null, swatch: 'linear-gradient(135deg, #60a5fa, #8b5cf6)', hint: 'Slate UI, full colour' },
  { id: 'matrix', label: 'Matrix', accent: '#39ff66', swatch: 'linear-gradient(135deg, #39ff66, #0d5420)', hint: 'Green phosphor terminal' },
  { id: 'amber', label: 'Amber CRT', accent: '#ff8a1f', swatch: 'linear-gradient(135deg, #ff8a1f, #7a3d08)', hint: 'Amber phosphor CRT with scanlines' },
  { id: 'lcd', label: 'LCD Green', accent: '#a8d84a', swatch: 'linear-gradient(135deg, #a8d84a, #4c6b24)', hint: 'Handheld LCD panel' }
];
const THEME_IDS = new Set(THEMES.map(theme => theme.id));
const themeById = id => THEMES.find(theme => theme.id === id) || THEMES[0];

// `accent` is null for the Classic theme (per-item colours) and a single colour
// for the phosphor skins (one accent for every slice and row dot).
function getNodeColor(node, idx, accent = null) {
  // Hidden space is pale-red only once the session is unlocked with the admin
  // password; while locked it uses a neutral grey. Match on the hidden-space
  // flags (the remainder row was renamed from 'Other protected space' to
  // 'Still hidden') rather than a name.
  const isHiddenSpace = node?.path === '__hidden__'
    || node?.name === 'hidden space...'
    || node?.isHiddenSpaceRemainder;
  if (isHiddenSpace) {
    return node?.hiddenSpaceAdminUnlocked === true ? 'rgba(255, 123, 138, 0.9)' : 'rgba(154, 160, 172, 0.9)';
  }
  if (accent) return accent;
  if (node?.name === 'smaller objects...') return COLOR_MAP['smaller objects...'];
  if (node?.type === 'special') return COLOR_MAP['hidden space...'];
  if (node?.type === 'file') return '#64748b';
  return COLOR_MAP[node?.name] || RING_COLORS[idx % RING_COLORS.length];
}

function getDriveKey(drive) {
  return drive?.filesystem || drive?.mount || drive?.name;
}

function recordCapacitySnapshot(phase, snapshot, renderer = {}, scan = {}) {
  if (!snapshot || snapshot.error) return;
  recordPerfInstant('capacity.snapshot', {
    phase,
    capturedPath: snapshot.capturedPath || null,
    drive: snapshot.drive || null,
    df: snapshot.df || null,
    statfs: snapshot.statfs || null,
    diskutil: snapshot.diskutil || null,
    symlinks: snapshot.symlinks || null,
    scan: {
      rootPath: scan.rootPath || null,
      indexedTreeBytes: Number(scan.indexedTreeBytes || 0),
      indexedObjectCount: Number(scan.indexedObjectCount || 0),
      hiddenSpaceEstimateBytes: Number(scan.hiddenSpaceEstimateBytes || 0),
      source: scan.source || 'fresh'
    },
    renderer: {
      currentDriveFreeBytes: Number(renderer.currentDriveFreeBytes || 0),
      currentDriveUsedBytes: Number(renderer.currentDriveUsedBytes || 0),
      currentDriveTotalBytes: Number(renderer.currentDriveTotalBytes || 0),
      currentTotalSizeBytes: Number(renderer.currentTotalSizeBytes || 0),
      displayedFreeBytes: Number(renderer.displayedFreeBytes || 0),
      displayedUsedBytes: Number(renderer.displayedUsedBytes || 0),
      displayedTotalBytes: Number(renderer.displayedTotalBytes || 0)
    }
  });
}

function syncDriveCapacityFromSnapshot(drive, snapshot) {
  if (!drive || !snapshot?.df) return drive;
  const total = Number(snapshot.df.totalBytes || drive.total || 0);
  const used = Number(snapshot.df.usedBytes || 0);
  const free = Number(snapshot.df.availableBytes || 0);
  // APFS volumes share their container's free space, so the volume's `total` is
  // much larger than the space actually available to it: `used / total`
  // understates fullness (a 245 GB disk with 148 MB free reads as 75%). The real
  // fraction is `used / (used + available)`, which is what `df`'s Capacity column
  // shows -- and like `df`, round up.
  const capacity = used + free;
  return {
    ...drive,
    total: total || drive.total,
    used: used || drive.used,
    free: free || drive.free,
    usePercent: capacity > 0 ? `${Math.ceil((used / capacity) * 100)}%` : drive.usePercent
  };
}

function quoteTerminalPath(value) {
  const text = String(value || '');
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function pathFromDataTransfer(dataTransfer) {
  const rawJson = dataTransfer.getData('application/json');
  if (rawJson) {
    try {
      const item = JSON.parse(rawJson);
      if (typeof item?.path === 'string') return item.path;
    } catch {}
  }
  const uri = dataTransfer.getData('text/uri-list').split(/\r?\n/).find(value => value && !value.startsWith('#'));
  if (uri?.startsWith('file://')) {
    try { return decodeURIComponent(uri.replace(/^file:\/\//, '')); } catch { return uri.replace(/^file:\/\//, ''); }
  }
  const plain = dataTransfer.getData('text/plain').trim();
  return plain.startsWith('/') ? plain : '';
}

function getCategoryDescription(node) {
  if (!node) return 'Hover an item in the chart or list to inspect it.';
  const nodePath = String(node.path || '').replace(/\/+$/, '');
  if (node.isHiddenSpaceRemainder) {
    return 'Unclassified protected space reported by the filesystem accounting difference. It is not represented by one ordinary Finder folder and should not be deleted from this app.';
  }
  if (node.type === 'special' || node.path === '__hidden__') {
    return 'A reconciliation entry for filesystem space that is not visible in the normal directory tree. Viewing its diagnostic categories requires Full Disk Access and may include protected system data.';
  }

  const pathDescriptions = [
    [/\/Applications\/Dia\.app$/, 'Dia is an AI-powered web browser made by The Browser Company of New York, the same team behind Arc. This app bundle contains the browser executable, resources and its local support files.'],
    [/\/Applications\/[^/]+\.app$/, 'An installed macOS application bundle. The visible .app item contains the application executable and bundled resources; inspect Package Contents only when you need to understand its internal files.'],
    [/\/System\/Volumes\/Data\/System$/, 'System (Data volume) — the writable APFS Data-volume System directory exposed alongside the sealed operating-system volume. It is macOS-managed and protected; do not delete or modify its contents.'],
    [/\/System$/, 'System (OS volume) — the sealed APFS operating-system volume containing macOS components. It is protected and should be treated as read-only.'],
    [/\/Library\/Preferences$/, 'Preferences — small .plist settings files used by macOS and applications. They are usually lightweight configuration data; review the owning app before deleting anything.'],
    [/\/Library\/Caches$/, 'Caches — temporary, reproducible data used to speed up applications and macOS services. They are generally safe to recreate, but active applications should be closed before cleanup.'],
    [/\/Library\/Application Support$/, 'Application Support — substantial working data, indexes, models and supporting files used by applications. It can be important to the app and is not equivalent to a disposable cache.'],
    [/\/Library\/Group Containers$/, 'Group Containers — shared application data used by related apps or extensions, often through Apple app groups. Deleting contents may affect multiple applications.'],
    [/\/Library\/Containers$/, 'Containers — sandboxed application data, preferences and caches separated per app. The owning application may depend on these files.'],
    [/\/Library\/Developer$/, 'Developer — SDKs, build products, simulators and other development-tool data. Size can grow quickly when Xcode or developer tooling is installed.'],
    [/\/Library\/Logs$/, 'Logs — diagnostic records produced by macOS and applications. Older logs are often disposable, but active troubleshooting data may still be useful.'],
    [/\/Library\/Mail$/, 'Mail — local message databases, attachments, indexes and account data used by Mail-compatible clients. Treat as personal data and do not delete casually.'],
    [/\/Library\/CloudStorage$/, 'CloudStorage — local synchronization roots for cloud-storage providers. Files may be placeholders, offline copies or sync metadata depending on the provider.'],
    [/\/Library\/Metadata$/, 'Metadata — search indexes and metadata databases used by macOS services. These files are system-managed and may be regenerated or protected.'],
    [/\/Library\/Frameworks$/, 'Frameworks — reusable dynamic libraries and support frameworks used by macOS and third-party software. Removing one can break dependent applications.'],
    [/\/System\/Library$/, 'System Library — Apple frameworks, services, fonts, drivers and other operating-system resources. This location is protected and should be treated as read-only.'],
    [/\/System\/Volumes\/Data\/private$/, 'Private system data — runtime state, services, caches and protected operating-system support files. Its contents are managed by macOS and are high-risk to delete.'],
    [/\/System\/Volumes\/Data\/usr$/, 'Unix userland — command-line tools, libraries and executables used by macOS and installed software. It is system-managed and protected.'],
    [/\/System\/Volumes\/Data\/Users\/[^/]+\/Library$/, 'The user Library — per-user preferences, application support, caches, mail, cloud data and service state. Different subfolders have very different deletion risks.'],
    [/\/System\/Volumes\/Data\/Library$/, 'The system-wide Library — shared application support, preferences, services, frameworks, logs and caches used by macOS and installed software.'],
    [/\/Users$/, 'Home directories and personal data belonging to local users. The largest subfolders commonly include Documents, Downloads, Movies, Pictures and the per-user Library.'],
    [/\/System\/Volumes\/Data\/Users\/[^/]+\/Applications$/, 'Per-user Applications — apps installed only for this macOS user. Finder’s global /Applications folder is separate; a small list here can be correct.'],
    [/\/Applications$/, 'Global Applications — apps installed for all users. Each .app is a bundle containing an executable and resources; application support data may live separately under a user or system Library.']
  ];
  const matched = pathDescriptions.find(([pattern]) => pattern.test(nodePath));
  if (matched) return matched[1];

  const descriptions = {
    System: 'macOS system components, sealed system content and operating-system resources. These items are protected from deletion. The two visible System rows represent the sealed OS volume and the writable Data volume; their exact distinction is described when each row is selected.',
    private: 'Private operating-system data, services, caches and runtime state. It is protected because changes can affect macOS stability.',
    usr: 'Unix userland tools, libraries and executables used by macOS and installed software.',
    Users: 'Home directories and personal data belonging to local users.',
    Applications: 'Installed applications and their bundled resources.',
    Library: 'Shared application support, preferences, services and caches. The exact role depends on the subfolder; use the path-specific guidance when available.',
    opt: 'Optional third-party or package-manager content.',
    Volumes: 'Mounted-volume metadata and mount points.'
  };
  return descriptions[node.name] || (node.type === 'directory'
    ? 'A directory containing the items shown by the current level of the disk map.'
    : 'A file entry reported by the filesystem scanner.');
}

const MAX_BREADCRUMB_CHARS = 18;

function compactBreadcrumbLabel(label) {
  const value = String(label || '');
  return value.length > MAX_BREADCRUMB_CHARS
    ? `${value.slice(0, MAX_BREADCRUMB_CHARS)}…`
    : value;
}

function isAppBundleNode(node) {
  if (node?.type !== 'directory') return false;
  const name = String(node.name || '').trim().toLowerCase();
  const nodePath = String(node.path || '').trim().toLowerCase();
  return name.endsWith('.app') || nodePath.endsWith('.app');
}

const ARCHIVE_FILE_SUFFIXES = ['.7z', '.bz2', '.cpio', '.gz', '.iso', '.rar', '.tar', '.tbz', '.tbz2', '.tgz', '.txz', '.xz', '.zip'];

function isArchiveNode(node) {
  if (!node || node.archiveVirtual) return false;
  const name = String(node.name || '').trim().toLowerCase();
  const nodePath = String(node.path || '').trim().toLowerCase();
  return node.type === 'file' && ARCHIVE_FILE_SUFFIXES.some(suffix => name.endsWith(suffix) || nodePath.endsWith(suffix));
}

function isPackageContainerNode(node) {
  if (isAppBundleNode(node)) return true;
  const name = String(node?.name || '').trim().toLowerCase();
  const nodePath = String(node?.path || '').trim().toLowerCase();
  const photosLibrary = node?.type === 'directory' && (name.endsWith('.photoslibrary') || nodePath.endsWith('.photoslibrary'));
  return Boolean(photosLibrary || isArchiveNode(node));
}

function normalizeArchiveTree(node) {
  if (!node) return node;
  return {
    ...node,
    size: Number.isFinite(Number(node.size)) ? Number(node.size) : 0,
    children: Array.isArray(node.children) ? node.children.map(normalizeArchiveTree) : []
  };
}

function getNodeChain(tree, targetPath) {
  if (!tree || !targetPath) return [];
  const chain = [];
  function visit(node) {
    chain.push(node);
    if (node.path === targetPath) return true;
    for (const child of node.children || []) {
      if (visit(child)) return true;
    }
    chain.pop();
    return false;
  }
  return visit(tree) ? chain : [];
}
function isWithinPath(candidatePath, rootPath) {
  if (typeof candidatePath !== 'string' || typeof rootPath !== 'string') return false;
  const candidate = candidatePath.replace(/\/+$/, '') || '/';
  const root = rootPath.replace(/\/+$/, '') || '/';
  return candidate === root || candidate.startsWith(`${root === '/' ? '' : root}/`);
}
function pathDirname(value) {
  if (typeof value !== 'string' || value === '/') return '/';
  const trimmed = value.replace(/\/+$/, '');
  const index = trimmed.lastIndexOf('/');
  return index <= 0 ? '/' : trimmed.slice(0, index);
}
function pathResolveForRenderer(value) {
  return typeof value === 'string' ? value.replace(/\/+$/, '') || '/' : null;
}
function remapTreePathPrefix(tree, oldRoot, newRoot) {
  if (!tree || !oldRoot || !newRoot) return tree;
  const remap = value => {
    if (typeof value !== 'string') return value;
    if (value === oldRoot) return newRoot;
    return value.startsWith(`${oldRoot}/`) ? `${newRoot}${value.slice(oldRoot.length)}` : value;
  };
  const path = remap(tree.path);
  const children = Array.isArray(tree.children)
    ? tree.children.map(child => remapTreePathPrefix(child, oldRoot, newRoot))
    : tree.children;
  return {
    ...tree,
    path,
    name: tree.path === oldRoot ? (newRoot.split('/').filter(Boolean).pop() || tree.name) : tree.name,
    children
  };
}
function replaceNodeWithDelta(tree, targetPath, updatedNode) {
  if (!tree) return tree;
  if (tree.path === targetPath) return { ...updatedNode, path: targetPath };
  if (!tree.children?.length) return tree;
  let changed = false;
  let sizeDelta = 0;
  const children = tree.children.map(child => {
    const next = replaceNodeWithDelta(child, targetPath, updatedNode);
    if (next !== child) {
      changed = true;
      sizeDelta += Number(next?.size || 0) - Number(child?.size || 0);
    }
    return next;
  });
  return changed
    ? { ...tree, size: Math.max(0, Number(tree.size || 0) + sizeDelta), children }
    : tree;
}

function removePathsFromTree(tree, paths) {
  if (!tree || !Array.isArray(paths) || paths.length === 0) return { tree, changed: false, removedCount: 0, removedBytes: 0 };
  const targets = new Set(paths.filter(path => typeof path === 'string' && path && !path.startsWith('__')));
  if (!targets.size) return { tree, changed: false, removedCount: 0, removedBytes: 0 };

  const visit = node => {
    if (!node?.children?.length) return { node, changed: false, removedCount: 0, removedBytes: 0 };
    let changed = false;
    let removedCount = 0;
    let removedBytes = 0;
    const children = [];
    for (const child of node.children) {
      if (targets.has(child.path)) {
        changed = true;
        removedCount += Math.max(1, Number(child.itemCount) || 0);
        removedBytes += Math.max(0, Number(child.size) || 0);
        continue;
      }
      const result = visit(child);
      if (result.changed) {
        changed = true;
        removedCount += result.removedCount;
        removedBytes += result.removedBytes;
      }
      children.push(result.node);
    }
    return changed
      ? {
        node: {
          ...node,
          size: Math.max(0, Number(node.size || 0) - removedBytes),
          itemCount: Math.max(0, (Number(node.itemCount) || 0) - removedCount),
          children
        },
        changed: true,
        removedCount,
        removedBytes
      }
      : { node, changed: false, removedCount: 0, removedBytes: 0 };
  };

  const result = visit(tree);
  return { tree: result.node, changed: result.changed, removedCount: result.removedCount, removedBytes: result.removedBytes };
}
const TYPE_ORDER = { directory: 0, file: 1, special: 2 };
const TYPE_FILTER_EXTENSIONS = Object.freeze({
  audio: new Set(['.aac', '.aiff', '.alac', '.caf', '.flac', '.m4a', '.m4b', '.mp3', '.oga', '.ogg', '.opus', '.wav', '.wma']),
  video: new Set(['.3gp', '.avi', '.flv', '.m2ts', '.m4v', '.mkv', '.mov', '.mp4', '.mpeg', '.mpg', '.ts', '.webm', '.wmv']),
  image: new Set(['.avif', '.bmp', '.gif', '.heic', '.heif', '.ico', '.jpeg', '.jpg', '.png', '.raw', '.svg', '.tif', '.tiff', '.webp']),
  archive: new Set(['.7z', '.bz2', '.cpio', '.gz', '.iso', '.rar', '.tar', '.tbz', '.tbz2', '.tgz', '.txz', '.xz', '.zip']),
  text: new Set(['.c', '.cc', '.cpp', '.css', '.csv', '.h', '.hpp', '.html', '.ini', '.js', '.json', '.jsx', '.log', '.md', '.py', '.rtf', '.sh', '.swift', '.toml', '.ts', '.tsx', '.txt', '.xml', '.yaml', '.yml']),
  document: new Set(['.doc', '.docx', '.epub', '.key', '.numbers', '.pages', '.pdf', '.ppt', '.pptx', '.xls', '.xlsx']),
  font: new Set(['.otf', '.ttf', '.woff', '.woff2']),
  database: new Set(['.db', '.mdb', '.sqlite', '.sqlite3'])
});

function getNodeFileClass(node, metadataByPath) {
  if (node?.type === 'directory') return 'folders';
  if (node?.type === 'special') return 'special';
  if (node?.type !== 'file') return 'other';
  const classified = String(metadataByPath?.[node.path]?.classification || '').toLowerCase();
  if (classified && classified !== 'file') return classified;
  const value = String(node.name || node.path || '').toLowerCase();
  const dot = value.lastIndexOf('.');
  const extension = dot >= 0 ? value.slice(dot) : '';
  for (const [category, extensions] of Object.entries(TYPE_FILTER_EXTENSIONS)) {
    if (extensions.has(extension)) return category;
  }
  return 'other';
}

const TYPE_FILTER_OPTIONS = [
  ['folders', 'Folders'],
  ['files', 'Files'],
  ['audio', 'Audio'],
  ['video', 'Video'],
  ['image', 'Image'],
  ['text', 'Text'],
  ['document', 'Document'],
  ['archive', 'Archive'],
  ['font', 'Font'],
  ['database', 'Database'],
  ['other', 'Other files'],
  ['special', 'System accounting']
];
const DEFAULT_VIEW_OPTIONS = {
  sortBy: 'size',
  sortDirection: 'desc',
  typeFilter: [],
  sizeFilter: 'all',
  dateFilter: 'all',
  nameQuery: '',
  // Cloud view only: independent availability filters (pure display filters).
  cloudOffline: false,
  cloudOnline: false
};

function getNodeDate(node, metadataByPath) {
  return Number(metadataByPath?.[node?.path]?.modifiedAt || node?.modifiedAt || 0);
}

// "Date added" is the item's creation time from the same metadata read that
// powers the Modified filter. Finder's own "Date Added" comes from Spotlight;
// on APFS the creation time is the closest value a plain `lstat` can give.
function getNodeAddedDate(node, metadataByPath) {
  return Number(metadataByPath?.[node?.path]?.createdAt || node?.createdAt || 0);
}

function matchesViewFilters(node, options, metadataByPath) {
  const query = options.nameQuery.trim().toLocaleLowerCase();
  if (query && !String(node.name || '').toLocaleLowerCase().includes(query)) return false;
  const selectedTypes = Array.isArray(options.typeFilter)
    ? options.typeFilter
    : (options.typeFilter && options.typeFilter !== 'all' ? [options.typeFilter] : []);
  if (selectedTypes.length) {
    const nodeClass = getNodeFileClass(node, metadataByPath);
    const matchesAnyType = selectedTypes.some(type => {
      if (type === 'files') return node.type === 'file';
      if (type === 'folders') return node.type === 'directory';
      if (type === 'special') return node.type === 'special';
      return nodeClass === type;
    });
    if (!matchesAnyType) return false;
  }

  const size = Number(node.size || 0);
  if (options.sizeFilter === '1mb' && size < 1e6) return false;
  if (options.sizeFilter === '100mb' && size < 100e6) return false;
  if (options.sizeFilter === '1gb' && size < 1e9) return false;

  const nodeDate = getNodeDate(node, metadataByPath);
  if (options.dateFilter !== 'all') {
    const days = Number(options.dateFilter);
    const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
    if (!nodeDate || nodeDate < cutoff) return false;
  }

  // Cloud availability: independent of the type list. Selecting exactly one of
  // "available offline" / "available online" restricts to that side; selecting
  // both (or neither) adds no constraint. Pure predicates -- never any I/O.
  // Only cloud nodes are affected, so a stale flag can never filter a local scan.
  const wantOffline = options.cloudOffline === true;
  const wantOnline = options.cloudOnline === true;
  if (wantOffline !== wantOnline && node?.cloudManaged === true) {
    if (wantOffline && !isAvailableOffline(node)) return false;
    if (wantOnline && !isAvailableOnline(node)) return false;
  }
  return true;
}

// The cloud "available offline" filter is a request to see the bytes that are
// actually on this Mac, so its view must be sized by `localBytes` rather than the
// cloud logical size. "Available online" items are dataless (`localBytes` 0), so
// that filter -- and every other view -- keeps the cloud size. Selecting both (or
// neither) adds no constraint, so it also keeps the cloud size. Restricted to
// cloud nodes so a lingering flag can never re-size a local scan.
function usesLocalCloudSizes(options, node) {
  return options?.cloudOffline === true
    && options?.cloudOnline !== true
    && node?.cloudManaged === true;
}

function sortNodes(nodes, options, metadataByPath) {
  const direction = options.sortDirection === 'asc' ? 1 : -1;
  return [...nodes].sort((a, b) => {
    let result = 0;
    if (options.sortBy === 'name') {
      result = String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base', numeric: true });
    } else if (options.sortBy === 'type') {
      result = (TYPE_ORDER[a.type] ?? 99) - (TYPE_ORDER[b.type] ?? 99);
      if (result === 0) result = String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base', numeric: true });
    } else if (options.sortBy === 'added') {
      result = getNodeAddedDate(a, metadataByPath) - getNodeAddedDate(b, metadataByPath);
    } else {
      result = (Number(a.size) || 0) - (Number(b.size) || 0);
    }
    if (result === 0) result = String(a.path || '').localeCompare(String(b.path || ''));
    return result * direction;
  });
}

const EMPTY_METADATA = Object.freeze({});
const MAX_PREVIEW_CHILDREN = 100;
const ARROW_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
const ARROW_MODULE_SELECTORS = [
  ['terminal', '.terminal-drawer'],
  ['view-options', '.view-options-panel'],
  ['context-menu', '.ctx-menu'],
  ['assistant', '.assistant-drawer']
];

function describeArrowElement(element) {
  if (!element || typeof element.closest !== 'function') {
    return { tag: null, id: null, className: null, closestModule: null };
  }
  const className = element.getAttribute?.('class') || (typeof element.className === 'string' ? element.className : null);
  const moduleMatch = ARROW_MODULE_SELECTORS.find(([, selector]) => element.closest(selector));
  return {
    tag: element.tagName ? element.tagName.toLowerCase() : null,
    id: element.id || null,
    className: className || null,
    closestModule: moduleMatch?.[0] || null
  };
}

function ThemedSelect({ value, options, onChange, ariaLabel }) {
  const [open, setOpen] = useState(false);
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const selectedIndex = Math.max(0, options.findIndex(option => option.value === value));
  const selectedOption = options[selectedIndex] || options[0];

  const close = (restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) window.requestAnimationFrame(() => triggerRef.current?.focus());
  };
  const choose = index => {
    const option = options[index];
    if (!option) return;
    onChange(option.value);
    setHighlightedIndex(index);
    close(true);
  };
  const openMenu = () => {
    setHighlightedIndex(selectedIndex);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = event => {
      if (!rootRef.current?.contains(event.target)) close();
    };
    window.addEventListener('pointerdown', onPointerDown);
    window.requestAnimationFrame(() => menuRef.current?.focus());
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  const handleTriggerKeyDown = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      if (!open) openMenu();
      else setHighlightedIndex(index => Math.min(options.length - 1, index + 1));
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      if (!open) openMenu();
      else setHighlightedIndex(index => Math.max(0, index - 1));
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (open) choose(highlightedIndex);
      else openMenu();
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      close();
    }
  };
  const handleMenuKeyDown = event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      setHighlightedIndex(index => Math.min(options.length - 1, index + 1));
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      setHighlightedIndex(index => Math.max(0, index - 1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHighlightedIndex(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setHighlightedIndex(options.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      choose(highlightedIndex);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Tab') {
      close();
    }
  };

  return (
    <div ref={rootRef} className="filter-select">
      <button
        ref={triggerRef}
        type="button"
        className={`filter-select-trigger ${open ? 'open' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={event => {
          event.stopPropagation();
          if (open) close();
          else openMenu();
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span>{selectedOption?.label || ''}</span>
        <ChevronDown size={10} />
      </button>
      {open && (
        <div ref={menuRef} className="filter-select-menu" role="listbox" tabIndex={-1} aria-label={ariaLabel} onClick={event => event.stopPropagation()} onKeyDown={handleMenuKeyDown}>
          {options.map((option, index) => (
            <button
              key={option.value}
              type="button"
              role="option"
              aria-selected={option.value === value}
              className={`filter-select-option ${index === highlightedIndex ? 'highlighted' : ''} ${option.value === value ? 'selected' : ''}`}
              onMouseEnter={() => setHighlightedIndex(index)}
              onClick={() => choose(index)}
            >
              <span>{option.label}</span>
              {option.value === value && <span className="filter-select-check" aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function CrawlLabel({ name, className = '', active = false }) {
  const labelRef = useRef(null);
  const textRef = useRef(null);
  const [hovered, setHovered] = useState(false);
  const [crawling, setCrawling] = useState(false);
  const [crawlDistance, setCrawlDistance] = useState(0);

  useEffect(() => {
    setCrawling(false);
    setCrawlDistance(0);
    if (!active && !hovered) return undefined;
    const timer = window.setTimeout(() => {
      const label = labelRef.current;
      const text = textRef.current;
      const overflow = label && text ? text.scrollWidth - label.clientWidth : 0;
      if (overflow > 1 && text) {
        setCrawlDistance(text.scrollWidth + 28);
        setCrawling(true);
      }
    }, 100);
    return () => window.clearTimeout(timer);
  }, [active, hovered, name]);

  return (
    <span
      ref={labelRef}
      className={`legend-label ${className} ${crawling ? 'is-crawling' : ''}`}
      style={crawling ? { '--crawl-distance': `${crawlDistance}px` } : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <span className="legend-label-track">
        <span ref={textRef} className="legend-label-text">{name}</span>
        {crawling && <span className="legend-label-text legend-label-copy" aria-hidden="true">{name}</span>}
      </span>
    </span>
  );
}

function buildShallowDisplayNode(
  node,
  options,
  metadataByPath,
  packageContentsShown = {},
  cache,
  optionsKey,
  needsMetadata
) {
  if (!node) return null;
  const packageCollapsed = isPackageContainerNode(node) && !packageContentsShown[node.path];
  const cacheKey = `${optionsKey}|shallow|${packageCollapsed ? 'collapsed' : 'expanded'}`;
  const cached = cache?.get(node);
  if (cached && cached.key === cacheKey && (!needsMetadata || cached.metadata === metadataByPath)) {
    return cached.value;
  }

  // In the "available offline" view the numbers describe bytes on this Mac, so
  // rank and size the children by `localBytes` (the parent total follows below).
  const localSizes = usesLocalCloudSizes(options, node);
  const sized = child => (localSizes ? { ...child, size: Number(child.localBytes) || 0 } : child);
  const candidates = packageCollapsed ? [] : (node.children || [])
    .filter(child => matchesViewFilters(child, options, metadataByPath))
    .map(sized);
  let children = candidates;
  let previewLimited = false;
  const previewTotalFiles = candidates.filter(child => child.type === 'file').length;
  const fileCandidates = candidates.filter(child => child.type === 'file');

  if (fileCandidates.length > MAX_PREVIEW_CHILDREN || candidates.length > MAX_PREVIEW_CHILDREN) {
    const rankedPool = fileCandidates.length > MAX_PREVIEW_CHILDREN ? fileCandidates : candidates;
    const ranked = sortNodes(rankedPool, { ...options, sortBy: 'size', sortDirection: 'desc' }, metadataByPath);
    children = sortNodes(ranked.slice(0, MAX_PREVIEW_CHILDREN), options, metadataByPath);
    previewLimited = children.length < candidates.length;
  }

  const value = {
    ...node,
    children,
    ...(localSizes ? { size: Number(node.localBytes) || 0 } : {}),
    previewLimited,
    previewTotalChildren: candidates.length,
    previewTotalFiles
  };
  cache?.set(node, { key: cacheKey, metadata: needsMetadata ? metadataByPath : null, value });
  return value;
}

function buildDisplayNode(
  node,
  options,
  metadataByPath,
  packageContentsShown = {},
  cache,
  optionsKey,
  needsMetadata
) {
  if (!node) return null;
  const packageCollapsed = isPackageContainerNode(node) && !packageContentsShown[node.path];
  const cacheKey = `${optionsKey}|${packageCollapsed ? 'collapsed' : 'expanded'}`;
  const cached = cache?.get(node);
  if (cached && cached.key === cacheKey && (!needsMetadata || cached.metadata === metadataByPath)) {
    return cached.value;
  }

  const children = packageCollapsed ? [] : sortNodes(
    (node.children || [])
      .filter(child => matchesViewFilters(child, options, metadataByPath))
      .map(child => buildDisplayNode(
        child,
        options,
        metadataByPath,
        packageContentsShown,
        cache,
        optionsKey,
        needsMetadata
      )),
    options,
    metadataByPath
  );
  // "Available offline" is about bytes on this Mac: each node is sized by its
  // `localBytes` (the same figure the "on this Mac" row shows), so the sunburst
  // slices and the centre hub agree with the filter instead of showing cloud sizes.
  const localSizes = usesLocalCloudSizes(options, node);
  const value = { ...node, children, ...(localSizes ? { size: Number(node.localBytes) || 0 } : {}) };
  cache?.set(node, { key: cacheKey, metadata: needsMetadata ? metadataByPath : null, value });
  return value;
}

// The Terminal keeps a scrollback, so cap it (characters) rather than letting a
// long session grow without bound.
const TERMINAL_LOG_LIMIT = 200_000;

// Pane resizing limits: the chart's share of the chart+file-list region, and the
// inspector's width in pixels.
const PANE_CHART_MIN = 0.25;
const PANE_CHART_MAX = 0.78;
const PANE_INSPECTOR_MIN = 220;
const PANE_INSPECTOR_MAX = 620;

const TERMINAL_COMMAND_PRESETS = [
  {
    command: 'pwd',
    label: 'pwd',
    syntax: 'pwd [-L|-P]',
    purpose: 'Print the current working directory.',
    options: '-L keeps the logical path; -P resolves physical symlinks.',
    examples: 'pwd\npwd -P',
    help: 'Print the current working directory. macOS options: -L uses the logical path; -P resolves physical symlinks. Examples: pwd, pwd -P. This drawer executes the safe pwd template only.'
  },
  {
    command: 'ls -lah',
    label: 'ls',
    syntax: 'ls [options] [path]',
    purpose: 'List files and folders in a directory.',
    options: '-a hidden entries; -A omit . and ..; -l long format; -h human sizes; -G color; -t modified-time order; -S size order; -R recursive.',
    examples: 'ls -lah\nls -lt ~/Library',
    help: 'List directory contents. Common macOS options: -a include hidden entries, -A omit . and .., -l long format, -h human sizes, -G colorize, -t sort by modified time, -S sort by size, -R recurse. Examples: ls -lah, ls -lt. This drawer permits read-only ls templates.'
  },
  {
    command: 'du -sh .',
    label: 'du -sh',
    syntax: 'du [options] [path]',
    purpose: 'Measure disk usage, normally as a directory summary.',
    options: '-s summary only; -h human-readable; -a every file; -d depth limit; -x one filesystem.',
    examples: 'du -sh .\ndu -sh ~/Library/Caches',
    help: 'Show disk usage for a directory. -s summary, -h human-readable sizes; common macOS options include -a all files, -d depth, -x stay on one filesystem. Examples: du -sh ., du -sh ~/Library/Caches. This drawer executes the safe du -sh template only.'
  },
  {
    command: 'df -h',
    label: 'df',
    syntax: 'df [options] [path]',
    purpose: 'Show free, used and available space for mounted filesystems.',
    options: '-h human-readable; -k 1024-byte blocks; -P portable format; -T type where supported.',
    examples: 'df -h\ndf -h /System/Volumes/Data',
    help: 'Show filesystem free/used space. -h human-readable, -k 1024-byte blocks, -P portable one-line format, -T filesystem type on supported macOS versions. Examples: df -h, df -h /System/Volumes/Data. This drawer executes the safe df -h template only.'
  },
  {
    command: 'clear',
    label: 'clear',
    syntax: 'clear',
    purpose: 'Clear the visible Terminal output without running a shell command.',
    options: 'No options. This is handled locally by Sunburst Disk.',
    examples: 'clear',
    help: 'Clear the Terminal output locally. No filesystem or shell operation is performed.'
  }
];

const TERMINAL_ADMIN_COMMAND_PRESETS = [
  {
    command: 'touch new-file.txt',
    label: 'touch',
    syntax: 'touch [file]',
    purpose: 'Create an empty file on a mounted drive.',
    options: 'Accepts relative or absolute paths; targets may leave the current folder but must be on a mounted drive and outside protected system roots.',
    examples: 'touch new-file.txt\ntouch /Users/me/elsewhere.txt',
    help: 'Admin-only write helper. Creates an empty file on a mounted drive (including outside the current folder); protected system paths, overwrite scripts and arbitrary shell syntax remain blocked.'
  },
  {
    command: 'mkdir -p new-folder',
    label: 'mkdir',
    syntax: 'mkdir -p [folder]',
    purpose: 'Create a folder, including missing parents, on a mounted drive.',
    options: '-p creates missing parents; targets may leave the current folder but must be on a mounted drive and outside protected system roots.',
    examples: 'mkdir -p new-folder\nmkdir -p /Users/me/new/nested',
    help: 'Admin-only write helper. Creates a directory on a mounted drive (including outside the current folder); protected system paths and arbitrary shell syntax remain blocked.'
  },
  {
    command: 'rm -- file.txt',
    label: 'rm',
    syntax: 'rm -- [file]',
    purpose: 'Remove one file or folder on a mounted drive.',
    options: '-- ends options; targets may be outside the current folder but must be on a mounted drive; protected system roots are refused.',
    examples: 'rm -- old-file.txt',
    help: 'Admin-only destructive helper. The app asks for confirmation before running it and blocks protected system paths.'
  },
  {
    command: 'mv -- source target',
    label: 'mv',
    syntax: 'mv -- [source] [target]',
    purpose: 'Move or rename an object on a mounted drive.',
    options: '-- ends options; source and destination may leave the current folder but must be on a mounted drive and outside protected system roots.',
    examples: 'mv -- draft.txt Archive/draft.txt',
    help: 'Admin-only move/rename helper. The app asks for confirmation and keeps both paths on mounted drives.'
  },
  {
    command: 'cp -R -- source target',
    label: 'cp -R',
    syntax: 'cp -R -- [source] [target]',
    purpose: 'Copy a file or folder on a mounted drive.',
    options: '-R copies directories; -- ends options; both paths may leave the current folder but must be on a mounted drive and outside protected system roots.',
    examples: 'cp -R -- Photos Photos-copy',
    help: 'Admin-only copy helper. The app asks for confirmation and keeps both paths on mounted drives and outside protected system roots.'
  },
  {
    command: 'ln -s -- target link-name',
    label: 'ln',
    syntax: 'ln -s -- [target] [link-name]',
    purpose: 'Create a symbolic link on a mounted drive.',
    options: '-s creates a symbolic link; -- ends options; both paths may leave the current folder but must be on a mounted drive and outside protected system roots.',
    examples: 'ln -s -- Documents Shared-Documents',
    help: 'Admin-only link helper. Creates a symbolic link without copying the target; the app asks for confirmation and blocks protected system paths.'
  }
];

function normalizeSmartCleanRiskValue(risk) {
  const value = String(risk || '').trim().toLowerCase().replaceAll('_', '-');
  if (value === 'safe') return 'safe';
  if (value === 'high' || value === 'high-risk' || value === 'high risk') return 'high';
  return 'review';
}

// Smart Clean candidates carry an ISO `modifiedAt`; surface its age so stale
// caches read like the review lists in comparable disk tools.
function smartCleanAgeDays(candidate) {
  const parsed = Date.parse(candidate?.modifiedAt || '');
  if (!Number.isFinite(parsed)) return null;
  const days = Math.floor((Date.now() - parsed) / 86400000);
  return days >= 0 ? days : null;
}

function formatSmartCleanAge(days) {
  if (days === null || days === undefined) return null;
  return days <= 0 ? 'today' : `${days}d ago`;
}

function buildSmartCleanTelemetry(candidates, riskFilter = 'all', categoryFilters = new Set()) {
  const categoryIds = [...categoryFilters];
  const normalized = (candidates || []).map(candidate => ({
    ...candidate,
    normalizedRisk: normalizeSmartCleanRiskValue(candidate.risk),
    rawRisk: String(candidate.risk ?? '')
  }));
  const visible = normalized.filter(candidate => (
    (riskFilter === 'all' || candidate.normalizedRisk === riskFilter)
      && (categoryIds.length === 0 || categoryIds.includes(candidate.categoryId))
  ));
  const counts = values => values.reduce((result, value) => ({ ...result, [value || '(empty)']: (result[value || '(empty)'] || 0) + 1 }), {});
  const sample = items => items.slice(0, 80).map(candidate => ({
    path: candidate.path,
    name: candidate.name,
    category: candidate.category,
    categoryId: candidate.categoryId,
    rawRisk: candidate.rawRisk,
    normalizedRisk: candidate.normalizedRisk,
    size: Number(candidate.size) || 0
  }));
  return {
    activeRiskFilter: riskFilter,
    activeCategoryIds: categoryIds,
    totalCandidates: normalized.length,
    rawRiskCounts: counts(normalized.map(candidate => candidate.rawRisk)),
    normalizedRiskCounts: counts(normalized.map(candidate => candidate.normalizedRisk)),
    visibleRiskCounts: counts(visible.map(candidate => candidate.normalizedRisk)),
    riskViolations: riskFilter === 'all' ? [] : sample(visible.filter(candidate => candidate.normalizedRisk !== riskFilter)),
    visibleCandidateCount: visible.length,
    visibleSample: sample(visible),
    candidateSample: sample(normalized)
  };
}

// Injected by Vite from package.json (see vite.config.js).
const APP_VERSION = __APP_VERSION__;
const ONBOARDING_STORAGE_KEY = 'sunburst-disk.onboarding-version';

// Content of the onboarding "Recent improvements" list: one entry per release,
// newest first. Add a new entry for each version — the running version's entry
// is shown on the "What's new" page after an update.
const RELEASE_HIGHLIGHTS = {
  '0.4.9': [
    'The Home screen now follows your mounted drives. Mount or eject a volume in Finder while Sunburst Disk is open and the drive row appears or disappears within a moment — no relaunch needed. It also refreshes when the window comes back to the front and when you return to Home after a scan.',
    'A drive ejected while it was the selected one is no longer kept as the selection.'
  ],
  '0.4.8': [
    'Two new themes, adapted from the cassette-futurism look of 1970s–80s hardware. Amber CRT is an amber phosphor terminal — warm black screen, glowing amber text, faint scanlines and a soft vignette. LCD Green is a handheld LCD panel — a yellow-green readout on dark olive with a fine pixel grid.',
    'Both are monochrome skins: the sunburst, the file-list dots and the Dock progress bar take the theme’s single accent colour, and the Theme menu now lists all four skins with a colour swatch. Your choice is remembered between launches; Classic and Matrix are unchanged.'
  ],
  '0.4.7': [
    'The Dock progress bar now actually appears in the installed app. It worked while running from source but stayed invisible in a normal launch, because macOS gives a running app’s Dock tile no content view to attach a bar to — the app now installs one, so the bar is there for every scan.',
    'Folder scans show honest progress. Progress inside a folder used to be measured against the whole disk, so a scan that was almost finished still read about 1% and the bar barely moved. A folder now tracks its own measured size — and when no size is known yet the bar is indeterminate, with a live item count, instead of pretending to be nearly done.',
    'Sort & Filter gained “Date added” and a clearer active state. Sorting by when an item first appeared replaces “Date modified”, and the funnel turns yellow whenever any sort or filter differs from the default, so an altered view is obvious at a glance. In cloud views the Type list now shows every option at once — no scrollbar hiding half the types.',
    'Typing the first letters of a name in the content list jumps to that row and scrolls it into view. A second letter narrows the search, and repeating a letter cycles through the names that start with it. Scrollbars were also brought in line with the app: one thin, themed bar everywhere instead of the system’s light one in some panes.'
  ],
  '0.4.6': [
    'Scans now show their progress on the Dock icon: a slim bar fills along the bottom of the app icon, mirroring the percentage in the window, and disappears when the scan finishes, is cancelled or fails. It keeps you informed while the window is behind another app.',
    'The bar follows your theme — the system accent colour in the default theme, the Matrix green when that theme is active, recolouring instantly if you switch mid-scan.'
  ],
  '0.4.5': [
    'Drag the borders between the sunburst, the file list and the inspector to give any pane the room it needs — or focus a border and use ←/→. Names now use the full width of the list instead of stopping at a fixed width, with a little more space before the size column.',
    'The app bundle is now signed, so macOS keeps your “Allow” answer for Downloads, Desktop and Documents instead of asking again. If access is still missing, a dismissible hint explains how to grant Full Disk Access once and opens that pane for you.'
  ],
  '0.4.4': [
    'One universal build: the same download now runs natively on Apple Silicon and on Intel Macs, including Quick Look previews and every other feature. There is no separate version to choose, and no Rosetta overhead on either kind of Mac.'
  ],
  '0.4.3': [
    'The Terminal pane predicts as you type: paths (including a destination folder outside the scanned tree), command names, each command’s options and past commands. ↑/↓ walk the list — up to 50 entries — Tab inserts the highlighted one, arrows stay cursor navigation, Esc collapses the list, ⌘Z undoes the last insertion, and command history survives a restart. Results now accumulate in a scrollable log, a button expands the pane over the whole area, and names with spaces are inserted already quoted.',
    'Administrator commands are no longer limited to the current folder: touch, mkdir -p, rm, mv, cp -R and ln -s can target any mounted drive, while protected system paths stay refused. Read-only commands never ask for a password, unlocking keeps a reusable macOS authorization, and a write refreshes the open folder immediately.',
    'New “Move & Symlink” in the sunburst and content-tree menus: pick a destination in the native folder panel, and the item moves there while a symlink keeps the old path working. You confirm first, and an Undo toast reverses it.'
  ],
  '0.4.2': [
    'Cloud view: with “Available Offline” active, the sunburst now sizes its slices and centre by the bytes actually stored on this Mac, instead of keeping the cloud sizes — so the chart matches the filter.',
    'The home screen shows a spinner while it enumerates the connected disks, which can take a moment when many volumes are mounted.'
  ],
  '0.4.1': [
    'Every cloud-trash label — the button, the confirmation, the success message and the recovery note — now follows the provider you are viewing, and names the right place: “Google Drive Trash”, or iCloud’s “Recently Deleted”. “Open Google Drive Trash” targets the account you actually scanned rather than a fixed account slot.',
    'Items staged in the cloud basket can be un-staged with ⌘Z — a local list undo that only edits the basket and never trashes or restores anything.'
  ],
  '0.4.0': [
    'Cloud items can now be moved to your provider’s Trash — staged in a separate cloud basket and removed only after you type the item count to confirm. This deletes from the cloud account and every synced device, so it is the one place the app changes remote data; local scans stay review-only.',
    'The cloud basket shows the batch (count and total) and makes clear that recovery is via Google Drive Trash for ~30 days — not an in-app undo and not local Trash — and that it does not free local disk space.'
  ],
  '0.3.10': [
    'Cloud views now show how much of each item is actually on this Mac, alongside its cloud size — an “on this Mac” total for the folder you are viewing and a small badge on every row that has local bytes. The figures come from the same read-only filesystem check the scan already makes (on-disk blocks), so nothing is read or downloaded.',
    'New availability filters in Sort & Filter: “Available Offline” and “Available Online” limit the list to what is stored on this Mac, or to cloud-only items. They are display filters and never download anything.'
  ],
  '0.3.9': [
    'Fixed cloud folders that still showed an approximate size (≥) even after “Calculate exact size”. Folders deeper than 8 levels stopped being measured at that depth, so a folder could read exact while you were inside it and approximate one level up. The limit is now far beyond real content, so an exact walk really is exact.'
  ],
  '0.3.8': [
    'Cloud Storage can now be explored. “Scan” a provider from the Cloud Storage panel to open its contents as a read-only sunburst and content tree, so you can see how a cloud drive is laid out before you open Finder.',
    'Cloud views measure the size each item takes in the cloud (what the provider reports — including items you have not downloaded), not the space it uses on this Mac, and never read a cloud file, so browsing downloads nothing.',
    'Cloud browsing is deliberately partial: streaming providers list slowly, so a snapshot stops at a time limit and says so. Nothing in a cloud view can be collected or deleted.'
  ],
  '0.3.7': [
    'Fixed the Smart Clean hang. It used to hash files to find duplicates — which made macOS *download* your iCloud documents — so it could stall for many minutes. It now only looks at files that are actually on this Mac; the preview went from minutes to under a second.',
    'New “Cloud Storage” on the home page: see how much each cloud drive holds in the cloud versus what it costs on this Mac, which files are not downloaded, and the local space the cloud clients keep. Read-only.'
  ],
  '0.3.6': [
    'Fixed the in-app updater. “Check for Updates…” downloaded the new version but then failed to open the installer because of a wrong system path.',
    'Download now mounts the disk image and opens its Finder window, so you can drag Sunburst Disk onto the Applications alias and reopen it.'
  ],
  '0.3.5': [
    'The startup disk’s fullness bar is now correct. APFS volumes share their container’s free space, so the old calculation understated how full the disk was — a 245 GB disk with 148 MB free read as 75%.',
    'The percentage now matches the Capacity column that Terminal’s df and Finder show.'
  ],
  '0.3.4': [
    '“Check for Updates…” now downloads the new version inside the app and opens the installer in Finder — just drag Sunburst Disk onto the Applications alias. No browser and no Terminal command.',
    'Because the app itself performs the download, the copy you install is not quarantined, so macOS opens it without the “unidentified developer” warning.'
  ],
  '0.3.3': [
    '“Check for Updates…” now lives in the app menu, directly under “About Sunburst Disk”.',
    'It reports the result in a native dialog — with a Download button when a newer version is available — instead of the old footer button.'
  ],
  '0.3.2': [
    'The startup disk now shows your real disk name; the app no longer ships any developer-machine disk data.',
    'New “Check for Updates…” in the home footer compares your version with the newest release and links to the download — it never installs anything on its own.',
    'The “What’s new” list is now written per release, so every update describes its own changes.'
  ],
  '0.3.1': [
    'The locked “hidden space…” slice is a neutral outline and pulses to fully transparent on hover; the pale-red fill is reserved for the unlocked session.',
    'The content-tree title scrolls automatically while a slice is hovered, Sort & Filter is a compact icon, and the preview badges are gone.',
    'Smart Clean rows show each candidate’s age and flag safe caches unused for 60+ days, ordered largest first.',
    'The startup disk now shows your real disk name instead of a hard-coded one.'
  ]
};

const CORE_FEATURES = [
  'Interactive sunburst and stable content-tree selection, including held ArrowUp/ArrowDown movement.',
  'Live Finder change reconciliation through the macOS FSEvents watcher and explicit Refresh.',
  'Review-first Collector and System Smart Clean preview with Safe, Moderate and High-risk tiers; protected roots remain blocked.',
  'Archive/package contents, Quick Look, Finder Reveal, Get Info, Open With, Terminal helpers and Classic/Matrix themes.'
];

export default function App() {
  const [viewState, setViewState]           = useState('drives');
  const [drives, setDrives]                 = useState([]);
  const [userHome, setUserHome]             = useState('');
  // True until the native drive enumeration resolves. With many mounted volumes
  // that call can take a moment, so the home screen shows a spinner meanwhile.
  const [drivesLoading, setDrivesLoading]   = useState(true);
  const [currentDrive, setCurrentDrive]     = useState(null);
  const [scannedTree, setScannedTree]       = useState(null);
  const [scanCache, setScanCache]           = useState({});
  // Set to the latest `fetchDrives` so listeners registered before its
  // declaration (the main-process event effect, window focus) can call it
  // without a stale closure.
  const drivesRefreshRef = useRef(null);
  const [driveMenuKey, setDriveMenuKey]     = useState(null);
  const [navStack, setNavStack]             = useState([]);
  const [historyBack, setHistoryBack]       = useState([]);
  const [historyForward, setHistoryForward] = useState([]);
  const [detailsOpen, setDetailsOpen]       = useState(true);
  const [theme, setTheme]                   = useState(() => {
    try {
      const saved = window.localStorage.getItem('sunburst-disk.theme');
      return THEME_IDS.has(saved) ? saved : 'classic';
    } catch { return 'classic'; }
  });
  // Every non-Classic theme is a monochrome phosphor skin: one accent for the
  // sunburst, row dots, the Dock bar and the theme's chrome.
  const monoTheme = theme !== 'classic';
  const themeAccent = themeById(theme).accent;
  const matrixTheme = theme === 'matrix';
  const [focusedNode, setFocusedNode]       = useState(null);
  const [pointerNode, setPointerNode]       = useState(null);
  const [itemDetails, setItemDetails]       = useState(null);
  const [detailsLoading, setDetailsLoading] = useState(false);
  const [hoveredNode, setHoveredNode]       = useState(null);
  const [highlightedPath, setHighlightedPath] = useState(null);
  const [keyboardNavigationActive, setKeyboardNavigationActive] = useState(false);
  const [treeSelectionPath, setTreeSelectionPath] = useState(null);
  const [loading, setLoading]               = useState(false);
    const [scanError, setScanError]       = useState(null);
  const [scanNotice, setScanNotice]     = useState(null);
  const [updateActivity, setUpdateActivity] = useState(null);

  const [scanProgress, setScanProgress]     = useState({ percent: 0, currentDir: '', itemsScanned: 0 });
  const pendingScanCompletionRef = useRef(null);
  const activeScanRequestRef = useRef(null);
  const scanRequestSequenceRef = useRef(0);
  // Mirrors `cloudView` for callbacks (enrichNode, navigateTo) that must forward
  // the cloud flag to `scanSubdir` without being re-created on every render.
  const cloudModeRef = useRef(false);
  // Request id of an in-flight folder-level cloud drill-down, so it can be
  // cancelled (a full folder walk is unbounded, unlike the provider scan).
  const nodeScanRequestRef = useRef(null);
  // Monotonic token so a superseded (long) folder walk cannot hijack the view.
  const nodeScanTokenRef = useRef(0);
  const [collector, setCollector]           = useState([]);
  const [isDragOver, setIsDragOver]         = useState(false);
  const [collectorExpanded, setCollectorExpanded] = useState(false);
  // Cloud basket: a SEPARATE container for cloud-only items. Never mixed with the
  // local Collector, and the only place a cloud item may be staged for removal.
  const [cloudBasket, setCloudBasket] = useState([]);
  // Staging-undo history: snapshots of the basket BEFORE each add/remove, so ⌘Z
  // can walk them back. This is purely local list state -- it can never trash or
  // restore anything.
  const cloudBasketRef = useRef([]);
  const cloudBasketUndoRef = useRef([]);
  cloudBasketRef.current = cloudBasket;
  const [cloudBasketOpen, setCloudBasketOpen] = useState(false);
  const [cloudBasketDragOver, setCloudBasketDragOver] = useState(false);
  const [cloudTrashConfirm, setCloudTrashConfirm] = useState(null);
  const [cloudTrashRunning, setCloudTrashRunning] = useState(false);
  const [cloudTrashProgress, setCloudTrashProgress] = useState(null);
  const [cloudTrashResult, setCloudTrashResult] = useState(null);
  const cloudTrashRequestRef = useRef(null);
  const [countdown, setCountdown]           = useState(null);
  const [contextMenu, setContextMenu]       = useState(null);
  const contextMenuRef = useRef(null);
  const [contextOpenWith, setContextOpenWith] = useState(null);
  const [viewOptions, setViewOptions]       = useState(DEFAULT_VIEW_OPTIONS);
  const [metadataByPath, setMetadataByPath] = useState({});
  const [breadcrumbsCompact, setBreadcrumbsCompact] = useState(false);
  const [breadcrumbsMenuOpen, setBreadcrumbsMenuOpen] = useState(false);
  const [viewOptionsOpen, setViewOptionsOpen] = useState(false);
  const [themesOpen, setThemesOpen] = useState(false);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalCommand, setTerminalCommand] = useState('df -h');
  const [terminalHelpKey, setTerminalHelpKey] = useState('df -h');
  const [terminalHelperHoverKey, setTerminalHelperHoverKey] = useState(null);
  const [terminalOutput, setTerminalOutput] = useState(null);
  const [terminalExpanded, setTerminalExpanded] = useState(false);
  const terminalOutputRef = useRef(null);
  const [terminalBusy, setTerminalBusy] = useState(false);
  const [terminalHistory, setTerminalHistory] = useState(() => loadTerminalHistory(terminalHistoryStorage()));
  const [terminalHistoryIndex, setTerminalHistoryIndex] = useState(-1);
  const [terminalAdminMode, setTerminalAdminMode] = useState(false);
  const [terminalAdminPassword, setTerminalAdminPassword] = useState('');
  const [terminalAdminPromptOpen, setTerminalAdminPromptOpen] = useState(false);
  const [terminalAdminError, setTerminalAdminError] = useState(null);
  // An admin command waiting for the password prompt (locked or expired session).
  const [terminalPendingAdminCommand, setTerminalPendingAdminCommand] = useState(null);
  // Predictive typing: the cursor drives which token is completed, and the
  // dropdown/ghost are pure UI over the loaded tree and static command data.
  const [terminalCursor, setTerminalCursor] = useState(0);
  const [terminalSuggestionIndex, setTerminalSuggestionIndex] = useState(0);
  const [terminalSuggestionDismissed, setTerminalSuggestionDismissed] = useState(false);
  const [terminalInputFocused, setTerminalInputFocused] = useState(false);
  const terminalInputRef = useRef(null);
  const terminalGhostRef = useRef(null);
  const terminalActiveOptionRef = useRef(null);
  const terminalUndoRef = useRef([]);
  const terminalLastEditRef = useRef(0);
  const terminalDirLoadingRef = useRef(new Set());
  const [terminalDirCache, setTerminalDirCache] = useState({});
  // Re-run the last command's folder after a write so the tree and chart match
  // the filesystem without waiting for a watcher event.
  const [terminalWriteTick, setTerminalWriteTick] = useState(0);
  const handledTerminalWriteRef = useRef(0);
  const [ejectingDriveKey, setEjectingDriveKey] = useState(null);
  const [moveSymlinkBusy, setMoveSymlinkBusy] = useState(null);
  const [moveSymlinkUndo, setMoveSymlinkUndo] = useState(null);
  // Pane layout: the chart/file-list split (as a share of the space left after
  // the inspector) and the inspector width in pixels. Dragged or arrow-keyed.
  const [paneLayout, setPaneLayout] = useState({ chartShare: 0.59, inspector: 286 });
  const paneDragRef = useRef(null);
  const scanAreaRef = useRef(null);
  const [permissionStatus, setPermissionStatus] = useState(null);
  const [permissionHintDismissed, setPermissionHintDismissed] = useState(false);
  const [terminalFrame, setTerminalFrame] = useState({ left: 20, top: 20 });
  const [smartCleanOpen, setSmartCleanOpen] = useState(false);
  const [smartCleanLoading, setSmartCleanLoading] = useState(false);
  const [smartCleanData, setSmartCleanData] = useState(null);
  const [smartCleanSelected, setSmartCleanSelected] = useState(() => new Set());
  const [smartCleanMenuOpen, setSmartCleanMenuOpen] = useState(false);
  const [cloudOpen, setCloudOpen] = useState(false);
  const [cloudSurvey, setCloudSurvey] = useState(null);
  const [cloudClientState, setCloudClientState] = useState(null);
  const [cloudError, setCloudError] = useState(null);
  // True while the scan view is showing a cloud provider tree rather than local
  // disk usage: it switches the loading UI, the read-only banner and the legend.
  const [cloudView, setCloudView] = useState(false);
  // The read-only cloud notice is an onboarding tip; it can be dismissed and is
  // shown again for each new cloud scan.
  const [cloudBannerDismissed, setCloudBannerDismissed] = useState(false);
  const [smartCleanScope, setSmartCleanScope] = useState('storage');
  const [smartCleanRiskFilter, setSmartCleanRiskFilter] = useState('all');
  const [smartCleanCategoryFilters, setSmartCleanCategoryFilters] = useState(() => new Set());
  const [hiddenSpaceAdminPromptOpen, setHiddenSpaceAdminPromptOpen] = useState(false);
  const [hiddenSpaceAdminPassword, setHiddenSpaceAdminPassword] = useState('');
  const [hiddenSpaceAdminError, setHiddenSpaceAdminError] = useState(null);
  const [hiddenSpaceAdminAuthorized, setHiddenSpaceAdminAuthorized] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantLoading, setAssistantLoading] = useState(false);
  const [assistantItem, setAssistantItem] = useState(null);
  const [assistantResult, setAssistantResult] = useState(null);
  const [assistantCopied, setAssistantCopied] = useState(false);
  const [assistantTransformMode, setAssistantTransformMode] = useState(null);
  const [assistantTransformError, setAssistantTransformError] = useState(null);
  const [folderWatchState, setFolderWatchState] = useState({ active: false, rootPath: null, updating: false, error: null, lastChangedAt: null });
  const [onboardingOpen, setOnboardingOpen] = useState(() => {
    try { return window.localStorage.getItem(ONBOARDING_STORAGE_KEY) !== APP_VERSION; } catch { return true; }
  });
  const [onboardingIsUpdate] = useState(() => {
    try {
      const previousVersion = window.localStorage.getItem(ONBOARDING_STORAGE_KEY);
      return Boolean(previousVersion) && previousVersion !== APP_VERSION;
    } catch { return false; }
  });
  const [askSiriSetupStatus, setAskSiriSetupStatus] = useState(null);

  const contextOpenWithRequestRef = useRef(0);
  const quickLookPathRef = useRef(null);
  const quickLookNodeRef = useRef(null);
  const quickLookKeyboardPriorityRef = useRef(false);
  const keyboardNavigationRef = useRef(false);
  const quickLookFollowRequestRef = useRef(0);
  const terminalDragRef = useRef(null);
  const terminalDrawerRef = useRef(null);
  const hiddenSpacePendingNodeRef = useRef(null);
  const terminalHelperPreviousHeightRef = useRef(null);
  const folderWatchTreeRef = useRef(null);
  const folderWatchTargetRef = useRef(null);
  const folderWatchBusyRef = useRef(false);
  const folderWatchQueuedRef = useRef(null);
  const folderWatchGenerationRef = useRef(0);
  const folderWatchUpdatingTimerRef = useRef(null);
  const arrowStateRef = useRef({ currentViewPath: null, visibleChildren: [], treeSelectionPath: null, pointerNode: null, focusedNode: null, hoveredNode: null, highlightedPath: null, keyboardNavigationActive: false });
  const arrowEventSequenceRef = useRef(0);
  const breadcrumbRef = useRef(null);
  const breadcrumbMeasureRef = useRef(null);
  const countdownTimerRef = useRef(null);
  const [nodeLoading, setNodeLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [packageContentsShown, setPackageContentsShown] = useState({});
  const [packageContentsStatus, setPackageContentsStatus] = useState({});
  const [archiveContentsByPath, setArchiveContentsByPath] = useState({});

  useEffect(() => {
    try { window.localStorage.setItem('sunburst-disk.theme', theme); } catch {}
  }, [theme]);

  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.setWindowLayout) return;
    const layout = viewState === 'drives' ? 'drives' : 'scan';
    void api.setWindowLayout(layout, layout === 'drives' ? drives.length : 0).catch(() => {});
  }, [drives.length, viewState]);

  useEffect(() => {
    const drawer = terminalDrawerRef.current;
    if (!drawer || !terminalOpen) return undefined;
    if (terminalHelperHoverKey) {
      if (terminalHelperPreviousHeightRef.current === null) {
        terminalHelperPreviousHeightRef.current = drawer.getBoundingClientRect().height;
      }
      const area = drawer.parentElement;
      const availableHeight = area ? Math.max(210, area.clientHeight - drawer.offsetTop - 16) : 420;
      const expandedHeight = Math.min(Math.max(terminalHelperPreviousHeightRef.current, 350), availableHeight);
      drawer.style.height = `${expandedHeight}px`;
    } else if (terminalHelperPreviousHeightRef.current !== null) {
      drawer.style.height = `${terminalHelperPreviousHeightRef.current}px`;
      terminalHelperPreviousHeightRef.current = null;
    }
    return undefined;
  }, [terminalHelperHoverKey, terminalOpen]);

  // Keep the Set identity stable; Sunburst uses it as a draw dependency.
  // Recreating it on every App render forced a full canvas redraw on unrelated UI updates.
  const collectedPaths = useMemo(() => new Set(collector.map(i => i.path)), [collector]);

  const addToCollector = useCallback((item) => {
    if (!canCollect(item)) return;
    setCollector(current => current.some(existing => existing.path === item.path)
      ? current
      : [...current, item]);
  }, []);

  const collectItem = useCallback(async (item) => {
    if (!canCollect(item)) return;
    if (!isAppBundleNode(item) || !window.electronAPI?.inspectAppRelated) {
      addToCollector(item);
      return;
    }
    try {
      const result = await window.electronAPI.inspectAppRelated(item.path);
      addToCollector({
        ...item,
        relatedResources: Array.isArray(result?.resources) ? result.resources : [],
        relatedResourcesLoaded: true
      });
    } catch {
      addToCollector({ ...item, relatedResources: [], relatedResourcesLoaded: true });
    }
  }, [addToCollector]);

  // Cloud basket entry points. Guarded by `canCloudBasket`, the single explicit
  // cloud allowance -- which also keeps local items out of the cloud basket.
  const recordCloudBasketUndo = useCallback(() => {
    const stack = cloudBasketUndoRef.current;
    stack.push(cloudBasketRef.current);
    if (stack.length > 50) stack.shift();
  }, []);

  const addToCloudBasket = useCallback((item) => {
    if (!canCloudBasket(item)) return;
    if (cloudBasketRef.current.some(existing => existing.path === item.path)) return;
    recordCloudBasketUndo();
    setCloudBasket(current => current.some(existing => existing.path === item.path)
      ? current
      : [...current, item]);
  }, [recordCloudBasketUndo]);

  const removeFromCloudBasket = useCallback((itemPath) => {
    if (!cloudBasketRef.current.some(item => item.path === itemPath)) return;
    recordCloudBasketUndo();
    setCloudBasket(current => current.filter(item => item.path !== itemPath));
  }, [recordCloudBasketUndo]);

  // ⌘Z target: restore the previous staged list. Never touches the filesystem.
  const undoCloudBasket = useCallback(() => {
    const previous = cloudBasketUndoRef.current.pop();
    if (previous) setCloudBasket(previous);
  }, []);

  // ── Debug instrumentation (enable in DevTools console: __DISK_DEBUG = true) ──
  const dbg = (...args) => { if (window.__DISK_DEBUG) console.log('[disk-analyzer]', ...args); };

  // Resolve a node BY PATH from the master tree — the single source of truth.
  // navStack may hold stale object copies after enrichment; resolving by path
  // guarantees chart, sidebar, and breadcrumbs always see identical data.
  function resolveByPath(tree, targetPath) {
    if (!tree || !targetPath) return null;
    if (tree.path === targetPath) return tree;
    if (targetPath.startsWith('__')
      && targetPath !== '__hidden__'
      && !targetPath.startsWith('__hidden__:')) return null;
    for (const c of tree.children || []) {
      const found = resolveByPath(c, targetPath);
      if (found) return found;
    }
    return null;
  }


  // Current node for navigation — resolved by path against the LIVE master
  // tree so enrichment updates propagate to chart + sidebar simultaneously.
  const rawCurrent = navStack.length > 0 ? navStack[navStack.length - 1] : scannedTree;
  const currentViewNode = useMemo(() => {
    if (rawCurrent && scannedTree && rawCurrent !== scannedTree) {
      return resolveByPath(scannedTree, rawCurrent.path) || rawCurrent;
    }
    return scannedTree || rawCurrent;
  }, [rawCurrent, scannedTree]);

  // Apply the same filtered/sorted view to the legend and sunburst. The master
  // tree remains untouched so navigation, sizes, and deletion stay authoritative.
  // The chart must stay anchored to the navigated folder. Using the hovered
  // subtree as canvas data made pointer movement change the hit-test geometry
  // under the pointer, which caused flicker, wrong previews and empty hubs.
  const liveHoveredNode = useMemo(() => {
    if (!hoveredNode?.path || !scannedTree) return hoveredNode;
    return resolveByPath(scannedTree, hoveredNode.path) || hoveredNode;
  }, [hoveredNode, scannedTree]);
  const currentArchiveChildren = currentViewNode?.path ? archiveContentsByPath[currentViewNode.path] : null;
  const currentViewDisplayNode = useMemo(() => {
    if (!currentViewNode || !Array.isArray(currentArchiveChildren)) return currentViewNode;
    return {
      ...currentViewNode,
      children: currentArchiveChildren,
      archiveContainer: true,
      itemCount: currentArchiveChildren.reduce((sum, child) => sum + 1 + (child.itemCount || 0), 0)
    };
  }, [currentViewNode, currentArchiveChildren]);
  const isCollapsedAppHover = Boolean(
    liveHoveredNode?.path?.toLowerCase?.().endsWith('.app')
      && !packageContentsShown[liveHoveredNode.path]
  );
  const previewSource = isCollapsedAppHover
    ? liveHoveredNode
    : liveHoveredNode && liveHoveredNode.children && liveHoveredNode.children.length > 0
      ? liveHoveredNode
      : currentViewDisplayNode;
  const needsDisplayMetadata = viewOptions.sortBy === 'added' || viewOptions.dateFilter !== 'all';
  const displayMetadata = needsDisplayMetadata ? metadataByPath : EMPTY_METADATA;
  const displayCacheRef = useRef(new WeakMap());
  const packageContentsKey = Object.keys(packageContentsShown)
    .filter(path => packageContentsShown[path])
    .sort()
    .join('\u001f');
  const displayOptionsKey = `${viewOptions.sortBy}|${viewOptions.sortDirection}|${viewOptions.typeFilter}|${viewOptions.sizeFilter}|${viewOptions.dateFilter}|${viewOptions.nameQuery}|avail:${viewOptions.cloudOffline ? 1 : 0}${viewOptions.cloudOnline ? 1 : 0}|packages:${packageContentsKey}`;
  const previewNode = useMemo(() => {
    const startedAt = performance.now();
    const isHoverPreview = previewSource?.path !== currentViewNode?.path;
    const result = isHoverPreview
      ? buildShallowDisplayNode(
        previewSource,
        viewOptions,
        displayMetadata,
        packageContentsShown,
        displayCacheRef.current,
        displayOptionsKey,
        needsDisplayMetadata
      )
      : buildDisplayNode(
        previewSource,
        viewOptions,
        displayMetadata,
        packageContentsShown,
        displayCacheRef.current,
        displayOptionsKey,
        needsDisplayMetadata
      );
    recordPerfEvent('display-tree.build', performance.now() - startedAt, {
      path: previewSource?.path || null,
      children: previewSource?.children?.length || 0,
      previewChildren: result?.children?.length || 0,
      previewTotalChildren: result?.previewTotalChildren || result?.children?.length || 0,
      role: 'content-preview',
      mode: isHoverPreview ? 'shallow' : 'recursive'
    });
    return result;
  }, [previewSource, currentViewNode, viewOptions, displayMetadata, packageContentsShown, displayOptionsKey, needsDisplayMetadata]);
  const chartNode = useMemo(() => {
    const startedAt = performance.now();
    const result = buildDisplayNode(
      currentViewDisplayNode,
      viewOptions,
      displayMetadata,
      packageContentsShown,
      displayCacheRef.current,
      displayOptionsKey,
      needsDisplayMetadata
    );
    recordPerfEvent('display-tree.build', performance.now() - startedAt, {
      path: currentViewDisplayNode?.path || null,
      children: currentViewDisplayNode?.children?.length || 0,
      role: 'chart'
    });
    return result;
  }, [currentViewDisplayNode, viewOptions, displayMetadata, packageContentsShown, displayOptionsKey, needsDisplayMetadata]);
  const colorAssignments = useMemo(() => Object.fromEntries((previewNode?.children || []).map((item, index) => [
    item.path,
    getNodeColor(item, index, themeAccent)
  ])), [previewNode, themeAccent]);
  const chartColorAssignments = useMemo(() => ({}), []);
  const focusedLiveNode = useMemo(() => {
    if (focusedNode && scannedTree) return resolveByPath(scannedTree, focusedNode.path) || focusedNode;
    return focusedNode;
  }, [focusedNode, scannedTree]);
  const focusedPath = focusedLiveNode?.path || null;

  const hoverPathRef = useRef(null);
  const handleHoverNode = useCallback((node) => {
    keyboardNavigationRef.current = false;
    quickLookKeyboardPriorityRef.current = false;
    setKeyboardNavigationActive(false);
    const nextPath = node?.path || null;
    if (hoverPathRef.current === nextPath) return;
    hoverPathRef.current = nextPath;
    recordPerfInstant('ui.hover-change', { path: nextPath, type: node?.type || null });
    setHoveredNode(node);
    setPointerNode(node);
    setFocusedNode(current => current?.path === nextPath ? current : node);
  }, []);

  dbg('render', {
    view: currentViewNode?.path,
    viewChildren: currentViewNode?.children?.length,
    hover: hoveredNode ? { p: hoveredNode.path, kids: hoveredNode.children?.length } : null,
    preview: previewNode?.path,
    previewChildren: previewNode?.children?.length,
    sort: viewOptions,
    stack: navStack.map(n => n.path)
  });

  // Refresh the drive list whenever the Home screen is (re)entered, including
  // the first mount, so a volume mounted or ejected while a scan was on screen
  // is picked up on the way back.
  useEffect(() => {
    if (viewState === 'drives') void drivesRefreshRef.current?.();
  }, [viewState]);

  // Mounts and ejects in Finder can complete before the backend watcher starts
  // (or without an event, for some network shares). Re-reading on window focus
  // is a cheap safety net; the list is only replaced by the fresh `df` rows.
  useEffect(() => {
    const refresh = () => { void drivesRefreshRef.current?.(); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  useEffect(() => {
    if (!window.electronAPI?.inspectItems || !previewSource?.children?.length) return undefined;
    if (viewOptions.sortBy !== 'added' && viewOptions.dateFilter === 'all') return undefined;
    let cancelled = false;
    const paths = previewSource.children
      .filter(node => node.path && !node.path.startsWith('__'))
      .slice(0, 300)
      .map(node => node.path);
    if (!paths.length) return undefined;
    const startedAt = performance.now();
    window.electronAPI.inspectItems(paths)
      .then(result => {
        recordPerfEvent('ipc.inspect-items', performance.now() - startedAt, { count: paths.length });
        if (cancelled) return;
        setMetadataByPath(current => ({ ...current, ...(result || {}) }));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [previewSource?.path, previewSource?.children, viewOptions.sortBy, viewOptions.dateFilter]);

  useEffect(() => {
    let cancelled = false;
    if (!focusedPath || !window.electronAPI?.inspectItem || focusedPath.startsWith('__')) {
      setItemDetails(null);
      setDetailsLoading(false);
      return undefined;
    }

    setDetailsLoading(true);
    const startedAt = performance.now();
    const detailTimer = window.setTimeout(() => {
      window.electronAPI.inspectItem(focusedPath)
      .then(result => {
        recordPerfEvent('ipc.inspect-item', performance.now() - startedAt, { path: focusedPath });
        if (!cancelled) setItemDetails(result?.metadata || null);
      })
      .catch(() => {
        if (!cancelled) setItemDetails(null);
      })
        .finally(() => {
          if (!cancelled) setDetailsLoading(false);
        });
    }, 90);

    return () => {
      cancelled = true;
      window.clearTimeout(detailTimer);
    };
  }, [focusedPath]);

  useEffect(() => {
    const breadcrumb = breadcrumbRef.current;
    const measure = breadcrumbMeasureRef.current;
    if (!breadcrumb || !measure) return undefined;
    const update = () => {
      const overflowing = measure.getBoundingClientRect().width > breadcrumb.clientWidth;
      const shouldCompact = overflowing && navStack.length > 3;
      setBreadcrumbsCompact(previous => previous === shouldCompact ? previous : shouldCompact);
      if (!overflowing) setBreadcrumbsMenuOpen(false);
    };
    const observer = new ResizeObserver(update);
    observer.observe(breadcrumb);
    update();
    return () => observer.disconnect();
  }, [navStack.length, detailsOpen]);

  useEffect(() => {
    const move = event => {
      const drag = terminalDragRef.current;
      if (!drag) return;
      const nextLeft = drag.left + event.clientX - drag.startX;
      const nextTop = drag.top + event.clientY - drag.startY;
      const maxLeft = Math.max(0, drag.bounds.width - drag.drawerWidth);
      const maxTop = Math.max(0, drag.bounds.height - drag.drawerHeight);
      setTerminalFrame({
        left: Math.max(0, Math.min(maxLeft, nextLeft)),
        top: Math.max(0, Math.min(maxTop, nextTop))
      });
    };
    const stop = () => { terminalDragRef.current = null; };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
  }, []);

  useEffect(() => {
    folderWatchTreeRef.current = scannedTree;
    folderWatchTargetRef.current = currentViewNode;
  }, [currentViewNode, scannedTree]);

  const reconcileFolderWatchChange = useCallback(async payload => {
    const targetNode = folderWatchTargetRef.current;
    const tree = folderWatchTreeRef.current;
    if (!payload || !targetNode?.path || targetNode.type !== 'directory' || !tree) return;
    if (payload.rootPath !== targetNode.path || folderWatchGenerationRef.current === 0) return;
    if (folderWatchBusyRef.current) {
      folderWatchQueuedRef.current = payload;
      return;
    }

    const rootPath = targetNode.path;
    if (payload.rootRenamedTo && payload.rootMissing) {
      const renamedRoot = pathResolveForRenderer(payload.rootRenamedTo);
      if (renamedRoot && renamedRoot !== rootPath && !renamedRoot.startsWith('__')) {
        const renamedTree = remapTreePathPrefix(tree, rootPath, renamedRoot);
        folderWatchTreeRef.current = renamedTree;
        setScannedTree(renamedTree);
        setNavStack(previous => previous.map(node => {
          const remappedPath = node?.path === rootPath
            ? renamedRoot
            : node?.path?.startsWith(`${rootPath}/`)
              ? `${renamedRoot}${node.path.slice(rootPath.length)}`
              : node?.path;
          return remappedPath ? (resolveByPath(renamedTree, remappedPath) || { ...node, path: remappedPath }) : node;
        }));
        setFocusedNode(previous => {
          if (!previous?.path) return previous;
          const remappedPath = previous.path === rootPath
            ? renamedRoot
            : previous.path.startsWith(`${rootPath}/`) ? `${renamedRoot}${previous.path.slice(rootPath.length)}` : previous.path;
          return resolveByPath(renamedTree, remappedPath) || { ...previous, path: remappedPath };
        });
        setHoveredNode(previous => previous?.path ? resolveByPath(renamedTree, previous.path === rootPath ? renamedRoot : previous.path.startsWith(`${rootPath}/`) ? `${renamedRoot}${previous.path.slice(rootPath.length)}` : previous.path) || null : previous);
        setPointerNode(previous => previous?.path ? resolveByPath(renamedTree, previous.path === rootPath ? renamedRoot : previous.path.startsWith(`${rootPath}/`) ? `${renamedRoot}${previous.path.slice(rootPath.length)}` : previous.path) || null : previous);
        setHighlightedPath(previous => previous === rootPath ? renamedRoot : previous?.startsWith(`${rootPath}/`) ? `${renamedRoot}${previous.slice(rootPath.length)}` : previous);
        setTreeSelectionPath(previous => previous === rootPath ? renamedRoot : previous?.startsWith(`${rootPath}/`) ? `${renamedRoot}${previous.slice(rootPath.length)}` : previous);
        setFolderWatchState(previous => ({ ...previous, active: true, updating: false, rootPath: renamedRoot, error: null, lastChangedAt: payload.observedAt || Date.now() }));
        recordPerfInstant('folder-watch.rename-recovered', { from: rootPath, to: renamedRoot });
        return;
      }
    }
    const knownDirectoryForPath = changedPath => {
      // Always reconcile from the event's parent. A renamed/deleted directory
      // may still exist in the old tree, but its former filesystem path no
      // longer exists and cannot be passed to scanSubdir.
      let candidatePath = changedPath === rootPath ? rootPath : pathDirname(changedPath);
      while (candidatePath && isWithinPath(candidatePath, rootPath)) {
        const knownNode = resolveByPath(tree, candidatePath);
        if (knownNode?.type === 'directory') return candidatePath;
        if (candidatePath === rootPath) break;
        const parentPath = pathDirname(candidatePath);
        if (parentPath === candidatePath) break;
        candidatePath = parentPath;
      }
      return rootPath;
    };
    const targetPaths = payload.fullScan
      ? [rootPath]
      : [...new Set((payload.changedPaths || [])
        .filter(changedPath => typeof changedPath === 'string' && isWithinPath(changedPath, rootPath))
        .map(knownDirectoryForPath))].slice(0, 4);
    if (!targetPaths.length) return;

    folderWatchBusyRef.current = true;
    if (folderWatchUpdatingTimerRef.current) window.clearTimeout(folderWatchUpdatingTimerRef.current);
    folderWatchUpdatingTimerRef.current = window.setTimeout(() => {
      folderWatchUpdatingTimerRef.current = null;
      if (folderWatchBusyRef.current && folderWatchTargetRef.current?.path === rootPath) {
        setFolderWatchState(previous => ({ ...previous, updating: true }));
      }
    }, 160);
    recordPerfInstant('folder-watch.reconcile-start', {
      rootPath,
      targetCount: targetPaths.length,
      fullScan: Boolean(payload.fullScan),
      changedCount: Array.isArray(payload.changedPaths) ? payload.changedPaths.length : 0,
      truncated: Boolean(payload.truncated),
      rootMissing: Boolean(payload.rootMissing)
    });
    setFolderWatchState(previous => ({ ...previous, lastChangedAt: payload.observedAt || Date.now() }));
    try {
      let nextTree = folderWatchTreeRef.current;
      for (const targetPath of targetPaths) {
        const result = await window.electronAPI.scanSubdir(targetPath);
        if (!result?.tree) throw new Error(result?.error || 'Folder reconciliation returned no tree');
        const updated = replaceNodeWithDelta(nextTree, targetPath, result.tree);
        if (updated) nextTree = updated;
      }
      if (folderWatchGenerationRef.current === 0
        || folderWatchTargetRef.current?.path !== rootPath
        || folderWatchTreeRef.current !== tree) return;
      folderWatchTreeRef.current = nextTree;
      setScannedTree(nextTree);
      setNavStack(previous => previous.map(node => {
        const updated = resolveByPath(nextTree, node.path);
        return updated || node;
      }));
      setFocusedNode(previous => previous?.path
        ? resolveByPath(nextTree, previous.path) || (isWithinPath(previous.path, rootPath) ? null : previous)
        : previous);
      setHoveredNode(previous => previous?.path ? resolveByPath(nextTree, previous.path) || null : previous);
      setPointerNode(previous => previous?.path ? resolveByPath(nextTree, previous.path) || null : previous);
      setHighlightedPath(previous => previous && isWithinPath(previous, rootPath) && !resolveByPath(nextTree, previous) ? null : previous);
      recordPerfInstant('folder-watch.reconcile-complete', { rootPath, targetCount: targetPaths.length });
      setFolderWatchState(previous => ({ ...previous, updating: false, error: null }));
    } catch (error) {
      recordPerfInstant('folder-watch.reconcile-error', { rootPath, message: error.message || 'Folder update failed' });
      if (folderWatchTargetRef.current?.path === rootPath && folderWatchTreeRef.current === tree) {
        setFolderWatchState(previous => ({ ...previous, updating: false, error: error.message || 'Folder update failed' }));
      }
    } finally {
      if (folderWatchUpdatingTimerRef.current) {
        window.clearTimeout(folderWatchUpdatingTimerRef.current);
        folderWatchUpdatingTimerRef.current = null;
      }
      if (folderWatchTargetRef.current?.path === rootPath) {
        setFolderWatchState(previous => ({ ...previous, updating: false }));
      }
      folderWatchBusyRef.current = false;
      const queued = folderWatchQueuedRef.current;
      folderWatchQueuedRef.current = null;
      if (queued && folderWatchGenerationRef.current !== 0
        && folderWatchTargetRef.current?.path === rootPath) {
        window.setTimeout(() => { void reconcileFolderWatchChange(queued); }, 0);
      }
    }
  }, []);

  useEffect(() => {
    const api = window.electronAPI;
    const watchPath = viewState === 'scan'
      && !loading
      && currentViewNode?.type === 'directory'
      && currentViewNode.path
      && !currentViewNode.path.startsWith('__')
      ? currentViewNode.path
      : null;
    const generation = folderWatchGenerationRef.current + 1;
    folderWatchGenerationRef.current = generation;
    folderWatchQueuedRef.current = null;
    folderWatchBusyRef.current = false;
    if (folderWatchUpdatingTimerRef.current) {
      window.clearTimeout(folderWatchUpdatingTimerRef.current);
      folderWatchUpdatingTimerRef.current = null;
    }

    if (!api?.watchCurrentFolder || !api?.onFolderWatchChange || !watchPath) {
      setFolderWatchState(previous => ({ ...previous, active: false, updating: false, rootPath: null, error: null }));
      if (api?.stopCurrentFolderWatcher) void api.stopCurrentFolderWatcher();
      return undefined;
    }

    const isCurrentGeneration = () => folderWatchGenerationRef.current === generation;
    const removeStatus = api.onFolderWatchStatus?.(status => {
      if (!isCurrentGeneration()) return;
      recordPerfInstant('folder-watch.status', {
        active: Boolean(status?.active),
        rootPath: status?.rootPath || watchPath,
        reason: status?.reason || null,
        error: status?.error || null
      });
      setFolderWatchState(previous => ({
        ...previous,
        active: Boolean(status?.active),
        rootPath: status?.rootPath || watchPath,
        error: status?.error || (status?.disabled ? 'Watcher disabled for protected or storage root' : null)
      }));
    });
    const removeChange = api.onFolderWatchChange(payload => {
      if (!isCurrentGeneration()) return;
      recordPerfInstant('folder-watch.event', {
        rootPath: payload?.rootPath || watchPath,
        changedCount: Array.isArray(payload?.changedPaths) ? payload.changedPaths.length : 0,
        fullScan: Boolean(payload?.fullScan),
        truncated: Boolean(payload?.truncated),
        rootMissing: Boolean(payload?.rootMissing),
        rootChanged: Boolean(payload?.rootChanged)
      });
      void reconcileFolderWatchChange(payload);
    });
    setFolderWatchState(previous => ({ ...previous, rootPath: watchPath, error: null }));
    void api.watchCurrentFolder(watchPath).then(result => {
      if (!isCurrentGeneration()) return;
      setFolderWatchState(previous => ({
        ...previous,
        active: Boolean(result?.active),
        rootPath: result?.rootPath || watchPath,
        error: result?.error || null
      }));
    }).catch(error => {
      if (isCurrentGeneration()) setFolderWatchState(previous => ({ ...previous, active: false, error: error.message || 'Watcher could not start' }));
    });

    return () => {
      folderWatchGenerationRef.current += 1;
      folderWatchQueuedRef.current = null;
      folderWatchBusyRef.current = false;
      if (folderWatchUpdatingTimerRef.current) {
        window.clearTimeout(folderWatchUpdatingTimerRef.current);
        folderWatchUpdatingTimerRef.current = null;
      }
      removeStatus?.();
      removeChange?.();
      if (api.stopCurrentFolderWatcher) void api.stopCurrentFolderWatcher();
    };
  }, [currentViewNode?.path, currentViewNode?.type, loading, reconcileFolderWatchChange, viewState]);

  // Close context menu on outside click
  useEffect(() => {
    const handler = () => {
      setContextMenu(null);
      setContextOpenWith(null);
      setDriveMenuKey(null);
      setBreadcrumbsMenuOpen(false);
      setViewOptionsOpen(false);
      setThemesOpen(false);
      setSmartCleanMenuOpen(false);
    };
    window.addEventListener('click', handler);
    return () => window.removeEventListener('click', handler);
  }, []);

  // Keep the latest in-memory tree in the per-drive cache. The cache lives for
  // the current app session, so returning to the drive can show it immediately.
  useEffect(() => {
    const driveKey = getDriveKey(currentDrive);
    if (!driveKey || !scannedTree) return;
    setScanCache(current => current[driveKey]?.tree === scannedTree
      ? current
      : { ...current, [driveKey]: { tree: scannedTree, scannedAt: Date.now() } });
  }, [currentDrive, scannedTree]);

  // Listen for main process messages
  useEffect(() => {
    if (!window.electronAPI) return;
    window.electronAPI.onAddToCollectorRequest?.(item => {
      void collectItem(item);
    });
    window.electronAPI.onScanProgress?.(prog => {
      setScanProgress(prev => ({ ...prev, ...prog }));
    });
    const removeAskSiriStart = window.electronAPI.onAskSiriStart?.(({ item } = {}) => {
      setAssistantItem(item || null);
      setAssistantResult(null);
      setAssistantTransformMode(null);
      setAssistantTransformError(null);
      setAssistantLoading(true);
      setAssistantOpen(true);
    });
    const removeAskSiriResult = window.electronAPI.onAskSiriResult?.(payload => {
      setAssistantLoading(false);
      setAssistantTransformMode(null);
      setAssistantTransformError(null);
      setAssistantResult(payload || { ok: false, error: 'No result returned.' });
      setAssistantOpen(true);
    });
    const removeQuickLookKey = window.electronAPI.onQuickLookKey?.(payload => {
      const key = payload?.key;
      recordPerfInstant('quick-look.helper-key', {
        key: key || null,
        path: payload?.path || quickLookPathRef.current || null,
        quickLookPath: quickLookPathRef.current || null,
        focusedPath: arrowStateRef.current.focusedNode?.path || null,
        pointerPath: arrowStateRef.current.pointerNode?.path || null,
        keyboardPriority: Boolean(keyboardNavigationRef.current || quickLookKeyboardPriorityRef.current)
      });
      if (key === 'closed') {
        if (!payload?.path || quickLookPathRef.current === payload.path) {
          quickLookPathRef.current = null;
          quickLookNodeRef.current = null;
          quickLookKeyboardPriorityRef.current = false;
        }
        return;
      }
      if (key !== ' ' && !ARROW_KEYS.has(key)) return;
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
    window.electronAPI.onScanComplete?.(payload => {
      setScanNotice(payload);
      window.setTimeout(() => setScanNotice(null), 5200);
      try {
        const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
        if (AudioContextCtor) {
          const audioContext = new AudioContextCtor();
          const oscillator = audioContext.createOscillator();
          const gain = audioContext.createGain();
          oscillator.type = 'sine';
          oscillator.frequency.value = 880;
          gain.gain.setValueAtTime(0.0001, audioContext.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.08, audioContext.currentTime + 0.015);
          gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + 0.22);
          oscillator.connect(gain).connect(audioContext.destination);
          oscillator.start();
          oscillator.stop(audioContext.currentTime + 0.24);
          oscillator.addEventListener('ended', () => { void audioContext.close(); }, { once: true });
        }
      } catch {}
    });
    const removeUpdateProgress = window.electronAPI.onUpdateProgress?.(payload => {
      setUpdateActivity(payload);
      if (payload?.phase === 'done' || payload?.phase === 'error') {
        window.setTimeout(() => setUpdateActivity(current => (current === payload ? null : current)), 9000);
      }
    });
    const removeVolumesChanged = window.electronAPI.onVolumesChanged?.(() => {
      void drivesRefreshRef.current?.();
    });
    return () => {
      removeAskSiriStart?.();
      removeAskSiriResult?.();
      removeQuickLookKey?.();
      removeUpdateProgress?.();
      removeVolumesChanged?.();
    };
  }, [collectItem]);
  // The main process reports filesystem-walk completion before the renderer has
  // committed the returned tree. Defer the native notification until the final
  // tree is visible, so its sound cannot precede the actual 100% UI state.
  useEffect(() => {
    if (loading || !scannedTree || !pendingScanCompletionRef.current || !window.electronAPI?.notifyScanComplete) return undefined;
    const payload = pendingScanCompletionRef.current;
    pendingScanCompletionRef.current = null;
    const timer = window.setTimeout(() => {
      void window.electronAPI.notifyScanComplete(payload.scanPath, payload.itemCount).catch(() => {});
    }, 0);
    return () => window.clearTimeout(timer);
  }, [loading, scannedTree]);

  const completeOnboarding = () => {
    setOnboardingOpen(false);
    try { window.localStorage.setItem(ONBOARDING_STORAGE_KEY, APP_VERSION); } catch {}
  };



  const handleSetupAskSiri = useCallback(async () => {
    try {
      const result = await window.electronAPI?.setupAskSiri?.();
      if (result?.exists) setAskSiriSetupStatus('Already set up — “Sunburst Disk — Ask Siri” is available.');
      else if (result?.opened) setAskSiriSetupStatus('Shortcuts opened — create or import “Sunburst Disk — Ask Siri”, then return here.');
      else setAskSiriSetupStatus(result?.error || 'Ask Siri setup could not be opened.');
    } catch (error) {
      setAskSiriSetupStatus(error?.message || 'Ask Siri setup could not be opened.');
    }
  }, []);

  const handleSaveShortcutGuide = useCallback(async () => {
    try {
      const result = await window.electronAPI?.saveTextFile?.('Sunburst-Disk-Ask-Siri-Shortcut-Guide.txt', shortcutGuideText);
      if (result?.ok) setAskSiriSetupStatus(`TXT guide saved to ${result.filePath || 'your selected location'}.`);
      else if (result?.canceled) setAskSiriSetupStatus('TXT guide save canceled.');
      else setAskSiriSetupStatus(result?.error || 'TXT guide could not be saved.');
    } catch (error) {
      setAskSiriSetupStatus(error?.message || 'TXT guide could not be saved.');
    }
  }, []);
  const fetchDrives = async () => {
    try {
      if (window.electronAPI) {
        const data = await window.electronAPI.getDrives();
        if (data?.userHome) setUserHome(data.userHome);
        if (data?.drives?.length > 0) {
          const startupDrive = data.drives.find(item => item.isStartup) || data.drives[0];
          const snapshotPath = startupDrive?.scanPath || startupDrive?.mount;
          if (snapshotPath && window.electronAPI.getCapacitySnapshot) {
            void window.electronAPI.getCapacitySnapshot(snapshotPath).then(snapshot => {
              const syncedDrive = syncDriveCapacityFromSnapshot(startupDrive, snapshot);
              setDrives(current => current.map(item => getDriveKey(item) === getDriveKey(startupDrive) ? syncedDrive : item));
              setCurrentDrive(current => current && getDriveKey(current) === getDriveKey(startupDrive) ? syncedDrive : current);
              recordCapacitySnapshot('home-load', snapshot, {
                currentDriveFreeBytes: syncedDrive.free,
                currentDriveUsedBytes: syncedDrive.used,
                currentDriveTotalBytes: syncedDrive.total,
                displayedFreeBytes: syncedDrive.free,
                displayedUsedBytes: syncedDrive.used,
                displayedTotalBytes: syncedDrive.total
              });
            }).catch(() => {});
          }
          setDrives(current => {
            const nativeKeys = new Set(data.drives.map(item => getDriveKey(item)));
            const savedFolders = current.filter(item => item.isCustomFolder && !nativeKeys.has(getDriveKey(item)));
            return [...data.drives, ...savedFolders];
          });
          // A drive that vanished (ejected in Finder) must not stay selected.
          // Custom folders and the synthetic cloud drive are not in `df`.
          setCurrentDrive(current => current && !current.isCustomFolder && !current.isCloudDrive
            && !data.drives.some(item => getDriveKey(item) === getDriveKey(current))
            ? null
            : current);
        }
      }
    } catch (e) { console.error('Drive fetch error:', e); }
    finally { setDrivesLoading(false); }
  };
  // Listeners registered above (volumes-changed, window focus, returning home)
  // call through this ref so they always run the current closure.
  drivesRefreshRef.current = fetchDrives;

  const handleCapacityCaptureStart = useCallback(() => {
    const drive = currentDrive || drives.find(item => item.isStartup) || drives[0];
    const targetPath = drive?.scanPath || drive?.mount;
    if (!targetPath || !window.electronAPI?.getCapacitySnapshot) return;
    void window.electronAPI.getCapacitySnapshot(targetPath).then(snapshot => {
      const syncedDrive = syncDriveCapacityFromSnapshot(drive, snapshot);
      recordCapacitySnapshot('capture-start', snapshot, {
        currentDriveFreeBytes: syncedDrive.free,
        currentDriveUsedBytes: syncedDrive.used,
        currentDriveTotalBytes: syncedDrive.total,
        currentTotalSizeBytes: scannedTree?.size,
        displayedFreeBytes: syncedDrive.free,
        displayedUsedBytes: syncedDrive.used,
        displayedTotalBytes: syncedDrive.total
      }, {
        rootPath: targetPath,
        indexedTreeBytes: scannedTree?.size,
        indexedObjectCount: scannedTree?.itemCount,
        source: scannedTree ? 'cache-or-current' : 'fresh'
      });
    }).catch(() => {});
  }, [currentDrive, drives, scannedTree]);

  const handleScanDrive = async (drive, { cloud = false } = {}) => {
    const requestId = `scan-${Date.now()}-${++scanRequestSequenceRef.current}`;
    activeScanRequestRef.current = requestId;
    cloudModeRef.current = cloud;
    setCloudView(cloud);
    setCloudBannerDismissed(false);
    setDriveMenuKey(null);
    setScanError(null);
    setScanNotice(null);
    pendingScanCompletionRef.current = null;
    setHistoryBack([]);
    setHistoryForward([]);
    setCurrentDrive(drive);
    setScannedTree(null);
    setNavStack([]);
    setFocusedNode(null);
    setTreeSelectionPath(null);
    setItemDetails(null);
    setMetadataByPath({});
    setPackageContentsShown({});
    setHoveredNode(null);
    setPointerNode(null);
    setHighlightedPath(null);
    setNodeLoading(false);
    setLoading(true);
    setViewState('scan');
    setScanProgress({ percent: -1, currentDir: 'Preparing…', itemsScanned: 0 });
    const scanPath = drive.scanPath || drive.mount;
    // A cloud provider has no meaningful local capacity -- `statfs` there reports
    // the boot disk -- so the capacity snapshot is local-disk-only.
    if (!cloud && window.electronAPI?.getCapacitySnapshot) {
      void window.electronAPI.getCapacitySnapshot(scanPath).then(snapshot => {
        const syncedDrive = syncDriveCapacityFromSnapshot(drive, snapshot);
        setDrives(current => current.map(item => getDriveKey(item) === getDriveKey(drive) ? syncedDrive : item));
        setCurrentDrive(current => current && getDriveKey(current) === getDriveKey(drive) ? syncedDrive : current);
        recordCapacitySnapshot('scan-start', snapshot, {
          currentDriveFreeBytes: syncedDrive.free,
          currentDriveUsedBytes: syncedDrive.used,
          currentDriveTotalBytes: syncedDrive.total,
          displayedFreeBytes: syncedDrive.free,
          displayedUsedBytes: syncedDrive.used,
          displayedTotalBytes: syncedDrive.total
        }, { rootPath: scanPath, source: 'fresh' });
      }).catch(() => {});
    }

    try {
      if (window.electronAPI) {
        // Accurate full scan — sizes are always fully computed by the main
        // process; detail (children) is returned for the first 10 levels and
        // lazy-loaded beyond that. No timeout, no mock fallback.
        const scanStartedAt = performance.now();
        // A custom folder is a subtree of a volume: its own previously measured
        // size (if any) is the only honest progress denominator, and without it
        // the bar must be indeterminate. A real volume keeps `statfs` sizing.
        const knownBytes = drive.isCustomFolder ? scanCache[getDriveKey(drive)]?.tree?.size : null;
        const expectedBytes = Number.isFinite(knownBytes) && knownBytes > 0 ? knownBytes : null;
        const data = await window.electronAPI.scanDirectory(scanPath, 10, requestId, cloud, expectedBytes, Boolean(drive.isCustomFolder));
        if (activeScanRequestRef.current !== requestId) return;
        recordPerfEvent('ipc.scan-directory', performance.now() - scanStartedAt, { path: scanPath, requestId });
        if (data?.canceled) {
          setLoading(false);
          setViewState('drives');
          return;
        }
        if (data?.tree) {
          data.tree.name = drive.name;
          if (!cloud && window.electronAPI?.getCapacitySnapshot) {
      void window.electronAPI.getCapacitySnapshot(scanPath).then(snapshot => {
        const syncedDrive = syncDriveCapacityFromSnapshot(drive, snapshot);
        setDrives(current => current.map(item => getDriveKey(item) === getDriveKey(drive) ? syncedDrive : item));
        setCurrentDrive(current => current && getDriveKey(current) === getDriveKey(drive) ? syncedDrive : current);
        recordCapacitySnapshot('scan-complete', snapshot, {
          currentDriveFreeBytes: syncedDrive.free,
          currentDriveUsedBytes: syncedDrive.used,
          currentDriveTotalBytes: syncedDrive.total,
          currentTotalSizeBytes: data.tree.size,
          displayedFreeBytes: syncedDrive.free,
          displayedUsedBytes: syncedDrive.used,
          displayedTotalBytes: syncedDrive.total
        }, {
                rootPath: scanPath,
                indexedTreeBytes: data.tree.size,
                indexedObjectCount: data.tree.itemCount,
                source: 'fresh'
              });
            }).catch(() => {});
          }

          if (drive.isCustomFolder) {
            setScanCache(current => ({ ...current, [getDriveKey(drive)]: { tree: data.tree, scannedAt: Date.now() } }));
            setDrives(current => {
              const nextDrive = { ...drive, filesystem: scanPath, mount: scanPath, scanPath, isCustomFolder: true, scannedAt: Date.now() };
              const existingIndex = current.findIndex(item => getDriveKey(item) === getDriveKey(nextDrive));
              if (existingIndex < 0) return [...current, nextDrive];
              const next = [...current];
              next[existingIndex] = { ...next[existingIndex], ...nextDrive };
              return next;
            });
          }
          setScannedTree(data.tree);
          setNavStack([data.tree]);
          setFocusedNode(data.tree);
          setItemDetails(null);
          setScanProgress({
            percent: 100,
            currentDir: 'Complete',
            itemsScanned: data.tree.itemCount || 0
          });
          pendingScanCompletionRef.current = cloud ? null : {
            scanPath,
            itemCount: data.tree.itemCount || 0
          };
          setLoading(false);
          return;
        }
        throw new Error(data?.error || 'Scan returned no tree');
      }
      // No Electron API (browser dev mode): nothing truthful to show.
      setLoading(false);
      setViewState('drives');
    } catch (e) {
      if (activeScanRequestRef.current !== requestId) return;
      console.error('Scan error:', e);
      setLoading(false);
      setScanError(e.message || 'The scan could not be completed');
    } finally {
      if (activeScanRequestRef.current === requestId) activeScanRequestRef.current = null;
    }
  };

  const cancelActiveScan = async () => {
    const requestId = activeScanRequestRef.current;
    if (!requestId) return;
    activeScanRequestRef.current = null;
    pendingScanCompletionRef.current = null;
    cloudModeRef.current = false;
    setCloudView(false);
    try {
      await window.electronAPI?.cancelScan?.(requestId);
    } catch {}
    setLoading(false);
    setNodeLoading(false);
    setScanError(null);
    setScanNotice(null);
    setScannedTree(null);
    setNavStack([]);
    setCurrentDrive(null);
    setFocusedNode(null);
    setTreeSelectionPath(null);
    setItemDetails(null);
    setMetadataByPath({});
    setHoveredNode(null);
    setPointerNode(null);
    setHighlightedPath(null);
    setViewState('drives');
  };

  const closeSavedFolder = drive => {
    if (!drive?.isCustomFolder) return;
    const driveKey = getDriveKey(drive);
    setDriveMenuKey(null);
    setDrives(current => current.filter(item => getDriveKey(item) !== driveKey));
    setScanCache(current => {
      const next = { ...current };
      delete next[driveKey];
      return next;
    });
  };

  const openSmartClean = async (scope = 'storage') => {
    if (!window.electronAPI?.smartCleanPreview) {
      alert('Smart Clean preview is available in the Electron app only.');
      return;
    }
    const folderPath = currentViewNode?.type === 'directory' && currentViewNode.path && !currentViewNode.path.startsWith('__')
      ? currentViewNode.path
      : null;
    const storagePath = currentDrive?.scanPath || currentDrive?.mount || null;
    if (scope === 'folder' && !folderPath) {
      alert('Current Folder Smart Clean requires an analyzed folder.');
      return;
    }
    setSmartCleanMenuOpen(false);
    setViewOptionsOpen(false);
    setThemesOpen(false);
    setSmartCleanScope(scope);
    setSmartCleanRiskFilter('all');
    setSmartCleanCategoryFilters(new Set());
    setSmartCleanOpen(true);
    setSmartCleanLoading(true);
    setSmartCleanData(null);
    setSmartCleanSelected(new Set());
    try {
      const result = await window.electronAPI.smartCleanPreview(
        scope,
        scope === 'folder' ? { folderPath } : { storagePath }
      );
      if (!result?.ok) throw new Error(result?.error || 'Smart Clean preview could not be created');
      const normalizedCandidates = (result.candidates || []).map(candidate => ({
        ...candidate,
        risk: normalizeSmartCleanRiskValue(candidate.risk)
      }));
      recordPerfInstant('smart-clean.preview-response', {
        scope,
        scopePath: result.scopePath || null,
        rawCandidateCount: (result.candidates || []).length,
        ...buildSmartCleanTelemetry(result.candidates || [], 'all', new Set())
      });
      setSmartCleanData({ ...result, candidates: normalizedCandidates });
    } catch (error) {
      setSmartCleanData({ ok: false, error: error.message, candidates: [], roots: [] });
    } finally {
      setSmartCleanLoading(false);
    }
  };

  // Read-only cloud footprint. The two halves are requested independently so the
  // fast one (client state) renders while the slow provider walk is still going.
  const openCloudStorage = () => {
    setCloudOpen(true);
    setCloudSurvey(null);
    setCloudClientState(null);
    setCloudError(null);
    if (!window.electronAPI?.cloudStorageSurvey) {
      setCloudError('Cloud Storage is unavailable in this build.');
      return;
    }
    window.electronAPI.cloudStorageSurvey()
      .then(result => {
        if (result?.ok === false) setCloudError(result.error || 'The cloud survey failed.');
        else setCloudSurvey(result);
      })
      .catch(error => setCloudError(error?.message || 'The cloud survey failed.'));
    if (window.electronAPI?.cloudStorageClientState) {
      window.electronAPI.cloudStorageClientState()
        .then(result => setCloudClientState(result?.clientState || []))
        .catch(() => setCloudClientState([]));
    } else {
      setCloudClientState([]);
    }
  };

  // Turn a surveyed provider into a synthetic drive so its read-only tree flows
  // through the normal scan view. The Rust walk is bounded (entries/depth/time)
  // and flags itself as partial, so this always terminates instead of hanging.
  const openCloudScan = (provider) => {
    if (!provider?.path) return;
    setCloudOpen(false);
    void handleScanDrive({
      filesystem: `cloud:${provider.id || provider.path}`,
      name: provider.name || 'Cloud Storage',
      mount: provider.path,
      scanPath: provider.path,
      total: 0,
      used: 0,
      free: 0,
      usePercent: '0%',
      isStartup: false,
      isCloudDrive: true
    }, { cloud: true });
  };

  const toggleSmartCleanCandidate = (candidatePath) => {
    setSmartCleanSelected(previous => {
      const next = new Set(previous);
      if (next.has(candidatePath)) next.delete(candidatePath);
      else next.add(candidatePath);
      return next;
    });
  };

  const exportSmartCleanSelection = async () => {
    if (!smartCleanData?.candidates?.length || smartCleanSelected.size === 0) return;
    const selected = smartCleanData.candidates.filter(candidate => smartCleanSelected.has(candidate.path));
    for (const candidate of selected) await collectItem(candidate);
    setSmartCleanSelected(new Set());
    setSmartCleanOpen(false);
    setCollectorExpanded(true);
  };

  const smartCleanCandidates = useMemo(() => smartCleanData?.candidates || [], [smartCleanData]);
  const smartCleanRiskCounts = smartCleanCandidates.reduce((counts, candidate) => {
    const risk = normalizeSmartCleanRiskValue(candidate.risk);
    return { ...counts, [risk]: (counts[risk] || 0) + 1 };
  }, { safe: 0, review: 0, high: 0 });
  const smartCleanVisibleCandidates = smartCleanCandidates
    .filter(candidate => {
      const riskMatches = smartCleanRiskFilter === 'all' || normalizeSmartCleanRiskValue(candidate.risk) === smartCleanRiskFilter;
      const categoryMatches = smartCleanCategoryFilters.size === 0 || smartCleanCategoryFilters.has(candidate.categoryId);
      return riskMatches && categoryMatches;
    })
    .sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0));
  const smartCleanSelectedItems = smartCleanCandidates.filter(candidate => smartCleanSelected.has(candidate.path));
  const smartCleanSelectedSize = smartCleanSelectedItems.reduce((sum, candidate) => sum + (Number(candidate.size) || 0), 0);

  useEffect(() => {
    if (!smartCleanOpen || smartCleanLoading || !smartCleanData) return;
    recordPerfInstant('smart-clean.render-snapshot', buildSmartCleanTelemetry(smartCleanCandidates, smartCleanRiskFilter, smartCleanCategoryFilters));
  }, [smartCleanCategoryFilters, smartCleanCandidates, smartCleanData, smartCleanLoading, smartCleanOpen, smartCleanRiskFilter, smartCleanVisibleCandidates.length]);

  const handleScanFolder = async () => {
    if (!window.electronAPI?.chooseFolder) {
      alert('Folder selection is available in the Electron app only.');
      return;
    }
    const result = await window.electronAPI.chooseFolder();
    if (result?.cancelled) return;
    if (!result?.folder) {
      alert(result?.error || 'A folder could not be selected.');
      return;
    }
    await handleScanDrive(result.folder);
  };

  const handleViewDrive = (drive) => {
    const cached = scanCache[getDriveKey(drive)]?.tree;
    if (!cached) {
      handleScanDrive(drive);
      return;
    }

    setDriveMenuKey(null);
    setScanError(null);
    cloudModeRef.current = false;
    setCloudView(false);
    setHistoryBack([]);
    setHistoryForward([]);
    setCurrentDrive(drive);
    setScannedTree(cached);
    setNavStack([cached]);
    setFocusedNode(cached);
    setTreeSelectionPath(null);
    setItemDetails(null);
    setHoveredNode(null);
    setHighlightedPath(null);
    setLoading(false);
    setViewState('scan');
  };

  // Deep-update a node in the tree by path, replacing it with updatedNode
  function updateNodeInTree(tree, targetPath, updatedNode) {
    if (tree.path === targetPath) return updatedNode;
    if (!tree.children || tree.children.length === 0) return tree;
    return {
      ...tree,
      children: tree.children.map(child => updateNodeInTree(child, targetPath, updatedNode))
    };
  }

  // Lazy-enrich a node with its real children (triggered by the chart when an
  // empty frontier directory becomes visible). Updates the master tree so
  // hover previews and the sidebar have live contents to broadcast.
  const enrichNode = useCallback(async (node) => {
    if (!window.electronAPI?.scanSubdir || !node?.path || node.path.startsWith('__')) return;
    if (isPackageContainerNode(node) && !packageContentsShown[node.path]) return;
    try {
      const scanStartedAt = performance.now();
      const result = await window.electronAPI.scanSubdir(node.path, false, cloudModeRef.current, null, false, Number.isFinite(node.size) && node.size > 0 ? node.size : null);
      recordPerfEvent('ipc.scan-subdir', performance.now() - scanStartedAt, { path: node.path });
      if (!result?.tree?.children || result.tree.children.length === 0) return;
      const enriched = {
        ...node,
        children: result.tree.children,
        size: result.tree.size ?? node.size,
        itemCount: Number.isFinite(result.tree.itemCount) ? result.tree.itemCount : result.tree.children.length,
        // A cloud sub-walk reports whether it finished; the node inherits that so
        // ancestors can be marked partial too.
        truncated: result.tree.truncated,
        // On-this-Mac bytes roll up with the same sum-of-children rule as size.
        localBytes: result.tree.localBytes
      };
      dbg('enriched', {
        path: node.path,
        gotChildren: result.tree.children.length,
        gotSize: result.tree.size,
        prevSize: node.size,
        prevChildren: node.children?.length ?? 0
      });
      setScannedTree(prev => {
        if (!prev) return prev;
        const next = updateNodeInTree(prev, node.path, enriched);
        // Cloud: recompute ancestors so the enriched child can never exceed them
        // and the shown total stays equal to the sum of the shown children.
        return cloudModeRef.current ? recomputeAncestorSizes(next, node.path) : next;
      });
      setNavStack(prev => prev.map(n => {
        if (n.path === node.path) return enriched;
        if (n.children?.some(c => c.path === node.path)) {
          return { ...n, children: n.children.map(c => c.path === node.path ? enriched : c) };
        }
        return n;
      }));
    } catch (e) { console.error('Enrich error:', e); }
  }, [packageContentsShown]);

  const commitNavigation = (nextStack, { recordHistory = true } = {}) => {
    if (!nextStack.length) return;
    const currentPath = navStack[navStack.length - 1]?.path;
    const nextPath = nextStack[nextStack.length - 1]?.path;
    if (currentPath === nextPath) return;
    recordPerfInstant('navigation.change', { from: currentPath || null, to: nextPath || null });

    if (recordHistory && navStack.length > 0) {
      setHistoryBack(previous => [...previous, navStack]);
      setHistoryForward([]);
    }
    setNavStack(nextStack);
    setFocusedNode(nextStack[nextStack.length - 1]);
    setTreeSelectionPath(null);
    setHoveredNode(null);
    setHighlightedPath(null);
  };

  const navigateHistory = (direction) => {
    const source = direction === 'back' ? historyBack : historyForward;
    if (!source.length || !navStack.length || !scannedTree) return;

    const targetStack = source[source.length - 1]
      .map(node => resolveByPath(scannedTree, node.path))
      .filter(Boolean);
    if (!targetStack.length) return;

    if (direction === 'back') {
      setHistoryBack(previous => previous.slice(0, -1));
      setHistoryForward(previous => [...previous, navStack]);
    } else {
      setHistoryForward(previous => previous.slice(0, -1));
      setHistoryBack(previous => [...previous, navStack]);
    }
    commitNavigation(targetStack, { recordHistory: false });
  };

  const openHiddenSpace = useCallback(async (node, { bypassAuth = false } = {}) => {
    if (!window.electronAPI?.scanHiddenSpace) {
      alert('Hidden Space access is available in the Electron app only.');
      return;
    }
    if (!hiddenSpaceAdminAuthorized && !bypassAuth) {
      hiddenSpacePendingNodeRef.current = node;
      setHiddenSpaceAdminError(null);
      setHiddenSpaceAdminPassword('');
      setHiddenSpaceAdminPromptOpen(true);
      return;
    }
    setNodeLoading(true);
    try {
      const result = await window.electronAPI.scanHiddenSpace(node?.hiddenSpaceAggregateSize || node?.size || 0);
      if (result?.tree) {
        setScannedTree(previous => previous ? updateNodeInTree(previous, '__hidden__', result.tree) : previous);
        setNavStack(previous => {
          const hiddenIndex = previous.findIndex(current => current.path === '__hidden__');
          const prefix = hiddenIndex >= 0 ? previous.slice(0, hiddenIndex) : previous;
          return [...prefix, result.tree];
        });
        setFocusedNode(result.tree);
        setTreeSelectionPath(null);
      } else if (result?.needsAdmin) {
        setHiddenSpaceAdminAuthorized(false);
        hiddenSpacePendingNodeRef.current = node;
        setHiddenSpaceAdminError(result.error || 'Administrator authorization is required.');
        setHiddenSpaceAdminPassword('');
        setHiddenSpaceAdminPromptOpen(true);
      } else if (result?.error && !result.settingsOpened) {
        alert(result.error);
      }
    } finally {
      setNodeLoading(false);
    }
  }, [hiddenSpaceAdminAuthorized]);

  const authorizeHiddenSpace = useCallback(async () => {
    if (!window.electronAPI?.authorizeHiddenSpace || !hiddenSpaceAdminPassword) return;
    setHiddenSpaceAdminError(null);
    try {
      const result = await window.electronAPI.authorizeHiddenSpace(hiddenSpaceAdminPassword);
      setHiddenSpaceAdminPassword('');
      if (!result?.ok) {
        setHiddenSpaceAdminError(result?.error || 'Administrator authentication failed.');
        return;
      }
      setHiddenSpaceAdminAuthorized(true);
      setHiddenSpaceAdminPromptOpen(false);
      const pendingNode = hiddenSpacePendingNodeRef.current;
      hiddenSpacePendingNodeRef.current = null;
      if (pendingNode) await openHiddenSpace(pendingNode, { bypassAuth: true });
    } catch (error) {
      setHiddenSpaceAdminPassword('');
      setHiddenSpaceAdminError(error?.message || 'Administrator authentication failed.');
    }
  }, [hiddenSpaceAdminPassword, openHiddenSpace]);

  const lockHiddenSpace = useCallback(async (node) => {
    try { await window.electronAPI?.revokeHiddenSpace?.(); } catch { /* best-effort revoke */ }
    setHiddenSpaceAdminAuthorized(false);
    setHiddenSpaceAdminPromptOpen(false);
    setHiddenSpaceAdminPassword('');
    setHiddenSpaceAdminError(null);
    const rootSource = navStack.find(current => current.path === '__hidden__') || node;
    const lockedRoot = rootSource ? {
      ...rootSource,
      path: '__hidden__',
      name: 'hidden space...',
      type: 'directory',
      children: [],
      hiddenSpaceAdminUnlocked: false,
      hiddenSpaceUnlocked: false,
      hiddenSpaceUnavailable: true
    } : null;
    setScannedTree(previous => previous && lockedRoot ? updateNodeInTree(previous, '__hidden__', lockedRoot) : previous);
    setNavStack(previous => {
      const hiddenIndex = previous.findIndex(current => current.path === '__hidden__');
      if (hiddenIndex < 0) return previous;
      return [...previous.slice(0, hiddenIndex), lockedRoot];
    });
    if (lockedRoot) setFocusedNode(lockedRoot);
    setTreeSelectionPath(null);
  }, [navStack]);

  const showPackageContents = useCallback(async (node) => {
    if (!isPackageContainerNode(node)) return;
    const archive = isArchiveNode(node);
    if (archive) {
      recordPerfInstant('archive.show-start', {
        path: node.path,
        name: node.name,
        cachedChildren: archiveContentsByPath[node.path]?.length || 0,
        nodeChildren: node.children?.length || 0,
        size: Number(node.size) || 0
      });
    }
    if (archive && !window.electronAPI?.scanArchive) {
      const message = 'Archive Viewer is unavailable in this build.';
      setPackageContentsStatus(previous => ({ ...previous, [node.path]: { status: 'error', message } }));
      alert(message);
      return;
    }
    if (!archive && !window.electronAPI?.scanSubdir) return;
    setNodeLoading(true);
    setPackageContentsStatus(previous => ({ ...previous, [node.path]: { status: 'loading', message: archive ? 'Listing archive without extraction…' : 'Reading package contents…' } }));
    try {
      const result = archive
        ? await window.electronAPI.scanArchive(node.path)
        : await window.electronAPI.scanSubdir(node.path, true);
      if (!result?.tree) throw new Error(result?.error || 'Package contents could not be read');
      const archiveTree = archive ? normalizeArchiveTree(result.tree) : result.tree;
      const children = archiveTree.children || [];
      if (archive) {
        recordPerfInstant('archive.show-response', {
          path: node.path,
          rootSize: Number(archiveTree.size) || 0,
          rootItemCount: Number(archiveTree.itemCount) || 0,
          childCount: children.length,
          children: children.slice(0, 20).map(child => ({ name: child.name, path: child.path, type: child.type, size: Number(child.size) || 0, archiveVirtual: Boolean(child.archiveVirtual) }))
        });
      }
      const enriched = {
        ...node,
        children,
        size: Number.isFinite(Number(archiveTree.size)) ? Number(archiveTree.size) : node.size,
        itemCount: Number.isFinite(archiveTree.itemCount) ? archiveTree.itemCount : children.length,
        archiveContainer: archive ? true : node.archiveContainer
      };
      const nextTree = scannedTree ? updateNodeInTree(scannedTree, node.path, enriched) : enriched;
      if (archive) {
        setArchiveContentsByPath(previous => ({ ...previous, [node.path]: children }));
        recordPerfInstant('archive.cache-write', {
          path: node.path,
          childCount: children.length,
          childSizes: children.slice(0, 20).map(child => Number(child.size) || 0)
        });
      }
      setScannedTree(nextTree);
      if (archive && nextTree) {
        const archiveChain = getNodeChain(nextTree, node.path);
        if (archiveChain.length) setNavStack(archiveChain);
        else setNavStack(previous => previous.map(current => current.path === node.path ? enriched : current));
      } else {
        setNavStack(previous => previous.map(current => current.path === node.path ? enriched : current));
      }
      setFocusedNode(enriched);
      setPackageContentsShown(previous => ({ ...previous, [node.path]: true }));
      setPackageContentsStatus(previous => ({ ...previous, [node.path]: { status: 'ready', message: `${children.length.toLocaleString()} top-level entries loaded` } }));
      if (archive) recordPerfInstant('archive.show-complete', { path: node.path, childCount: children.length, firstChildSizes: children.slice(0, 20).map(child => Number(child.size) || 0) });
    } catch (error) {
      const message = error.message || 'Package contents could not be read';
      if (archive) recordPerfInstant('archive.show-error', { path: node.path, message });
      setPackageContentsStatus(previous => ({ ...previous, [node.path]: { status: 'error', message } }));
      alert(message);
    } finally {
      setNodeLoading(false);
    }
  }, [scannedTree, archiveContentsByPath]);

  const hidePackageContents = useCallback((node) => {
    if (!isPackageContainerNode(node)) return;
    if (isArchiveNode(node)) {
      setArchiveContentsByPath(previous => {
        const next = { ...previous };
        delete next[node.path];
        return next;
      });
    }
    setScannedTree(previous => {
      const liveNode = resolveByPath(previous, node.path) || node;
      return previous ? updateNodeInTree(previous, node.path, { ...liveNode, children: [], itemCount: 0 }) : previous;
    });
    setNavStack(previous => {
      const packageIndex = previous.findIndex(current => current.path === node.path);
      if (packageIndex < 0) return previous;
      return previous.slice(0, packageIndex + 1).map(current => current.path === node.path ? { ...current, children: [], itemCount: 0 } : current);
    });
    setFocusedNode(current => current?.path === node.path ? { ...current, children: [], itemCount: 0 } : current);
    setHoveredNode(current => current?.path === node.path ? null : current);
    setPackageContentsShown(previous => ({ ...previous, [node.path]: false }));
    setPackageContentsStatus(previous => ({ ...previous, [node.path]: { status: 'idle', message: 'Package contents hidden' } }));
    if (isArchiveNode(node)) recordPerfInstant('archive.hide', { path: node.path });
  }, []);

  const togglePackageContents = useCallback((node) => {
    if (!isPackageContainerNode(node)) return;
    if (packageContentsShown[node.path]) hidePackageContents(node);
    else void showPackageContents(node);
  }, [hidePackageContents, packageContentsShown, showPackageContents]);

  useEffect(() => {
    if (!window.electronAPI?.onTogglePackageContentsRequest) return undefined;
    const unsubscribe = window.electronAPI.onTogglePackageContentsRequest(item => {
      const liveNode = resolveByPath(scannedTree, item?.path) || item;
      togglePackageContents(liveNode);
    });
    return () => unsubscribe?.();
  }, [scannedTree, togglePackageContents]);

  const navigateTo = async (node, stackIndex) => {
    if (stackIndex !== undefined) {
      commitNavigation(navStack.slice(0, stackIndex + 1));
      return;
    }

    if (!node) return;
    if (node.isHiddenSpaceRemainder) {
      setFocusedNode(node);
      setTreeSelectionPath(node.path);
      return;
    }
    if (node.isHiddenSpaceChild) {
      if (node.hiddenSpaceDepth === 1 && navStack.some(current => current.path === '__hidden__')) {
        commitNavigation([...navStack, node]);
      } else {
        setFocusedNode(node);
        setTreeSelectionPath(node.path);
      }
      return;
    }
    if (node.type === 'special' || node.path === '__hidden__') {
      setFocusedNode(node);
      await openHiddenSpace(node);
      return;
    }
    const archiveChildren = isArchiveNode(node)
      ? (archiveContentsByPath[node.path] || node.children || [])
      : [];
    const canNavigateArchive = isArchiveNode(node) && packageContentsShown[node.path] && archiveChildren.length > 0;
    if (isArchiveNode(node)) {
      recordPerfInstant('archive.navigate-attempt', {
        path: node.path,
        type: node.type,
        shown: Boolean(packageContentsShown[node.path]),
        cachedChildren: archiveContentsByPath[node.path]?.length || 0,
        nodeChildren: node.children?.length || 0,
        canNavigate: canNavigateArchive
      });
    }
    if (node.type !== 'directory' && !node.archiveVirtual && !canNavigateArchive) {
      setFocusedNode(node);
      return;
    }

    if (canNavigateArchive && node.type !== 'directory') {
      const archiveNode = { ...node, children: archiveChildren, archiveContainer: true };
      const archiveChain = getNodeChain(scannedTree, node.path);
      const targetStack = archiveChain.length
        ? [...archiveChain.slice(0, -1), archiveNode]
        : [...navStack, archiveNode];
      setScannedTree(previous => previous ? updateNodeInTree(previous, node.path, archiveNode) : previous);
      if (isArchiveNode(node)) recordPerfInstant('archive.navigate-commit', { path: node.path, targetDepth: targetStack.length, childCount: archiveChildren.length, childSizes: archiveChildren.slice(0, 20).map(child => Number(child.size) || 0) });
      commitNavigation(targetStack);
      return;
    }

    // A clicked slice can be several rings below the current view. Resolve the
    // full path so center-click always has the real parent available.
    let updatedTree = scannedTree;
    let targetStack = getNodeChain(updatedTree, node.path);
    // A cloud folder whose subtree was only partially walked (the bounded
    // provider scan leaves many children "partial") is re-walked in full when
    // the user opens it, even though it already has children -- that is what
    // gives every child a real size instead of "partial".
    const cloudNeedsFullScan = cloudModeRef.current && Boolean(node.truncated);
    const needsLazyScan = (
      window.electronAPI?.scanSubdir &&
      node.path &&
      !node.path.startsWith('__') &&
      !node.archiveVirtual &&
      ((node.children && node.children.length === 0) || cloudNeedsFullScan)
    );

    if (needsLazyScan) {
      setNodeLoading(true);
      const token = ++nodeScanTokenRef.current;
      const requestId = cloudModeRef.current
        ? `subdir-${Date.now()}-${++scanRequestSequenceRef.current}`
        : null;
      nodeScanRequestRef.current = requestId;
      try {
        const result = await window.electronAPI.scanSubdir(node.path, false, cloudModeRef.current, requestId, false, Number.isFinite(node.size) && node.size > 0 ? node.size : null);
        // A newer navigation or a cancel superseded this walk: drop the result.
        if (token !== nodeScanTokenRef.current) return;
        if (result?.canceled) return;
        if (result?.tree?.children?.length > 0) {
          const enrichedNode = {
            ...node,
            children: result.tree.children,
            size: result.tree.size ?? node.size,
            truncated: result.tree.truncated,
            localBytes: result.tree.localBytes
          };
          const updated = updateNodeInTree(scannedTree, node.path, enrichedNode);
          updatedTree = cloudModeRef.current ? recomputeAncestorSizes(updated, node.path) : updated;
          setScannedTree(updatedTree);
          targetStack = getNodeChain(updatedTree, node.path);
        }
      } catch (error) {
        console.error('Navigation scan error:', error);
      } finally {
        if (token === nodeScanTokenRef.current) {
          nodeScanRequestRef.current = null;
          setNodeLoading(false);
        }
      }
    }

    if (!targetStack.length) targetStack = [...navStack, node];
    commitNavigation(targetStack);
  };

  const navigateUp = () => {
    if (navStack.length > 1) {
      commitNavigation(navStack.slice(0, -1));
    } else {
      setViewState('drives');
    }
  };

  // Stop a long folder-level cloud walk and keep whatever partial tree we have.
  const cancelNodeScan = async () => {
    const requestId = nodeScanRequestRef.current;
    nodeScanRequestRef.current = null;
    nodeScanTokenRef.current += 1;
    if (requestId) {
      try {
        await window.electronAPI?.cancelScan?.(requestId);
      } catch {}
    }
    setNodeLoading(false);
  };

  // Opt-in Finder Get-Info parity: a folder whose bounded walk hit the cap can be
  // walked in full, on demand. Visible (progress + cancel) and user-initiated, so
  // a routine folder open never runs a runaway walk.
  const calculateExactSize = async (node) => {
    if (!window.electronAPI?.scanSubdir || !node?.path || node.path.startsWith('__')) return;
    const token = ++nodeScanTokenRef.current;
    const requestId = `exact-${Date.now()}-${++scanRequestSequenceRef.current}`;
    nodeScanRequestRef.current = requestId;
    setNodeLoading(true);
    try {
      const result = await window.electronAPI.scanSubdir(node.path, false, true, requestId, true, Number.isFinite(node.size) && node.size > 0 ? node.size : null);
      if (token !== nodeScanTokenRef.current) return;
      if (result?.canceled) return;
      if (result?.tree) {
        const live = resolveByPath(scannedTree, node.path) || node;
        const enriched = {
          ...live,
          children: result.tree.children,
          size: result.tree.size ?? live.size,
          itemCount: Number.isFinite(result.tree.itemCount) ? result.tree.itemCount : live.itemCount,
          truncated: result.tree.truncated,
          localBytes: result.tree.localBytes
        };
        const updated = updateNodeInTree(scannedTree, node.path, enriched);
        const next = cloudModeRef.current ? recomputeAncestorSizes(updated, node.path) : updated;
        setScannedTree(next);
        setNavStack(previous => previous.map(entry => (
          entry.path === node.path ? resolveByPath(next, node.path) || entry : entry
        )));
      }
    } catch (error) {
      console.error('Exact-size scan error:', error);
    } finally {
      if (token === nodeScanTokenRef.current) {
        nodeScanRequestRef.current = null;
        setNodeLoading(false);
      }
    }
  };

  // ── Drag & Drop for Collector ────────────────────────────────────────────────
  const removeFromCollector = (itemPath) => {
    setCollector(c => c.filter(i => i.path !== itemPath));
  };

  const handleDrop = useCallback((e) => {
    e.preventDefault();
    setIsDragOver(false);
    const raw = e.dataTransfer.getData('application/json');
    if (!raw) return;
    try { void collectItem(JSON.parse(raw)); } catch {}
  }, [collectItem]);

  // The cloud basket's own drop target. Guarded by `canCloudBasket`, so dropping a
  // local row here is a no-op rather than a cross-contamination.
  const handleCloudBasketDrop = useCallback((event) => {
    event.preventDefault();
    setCloudBasketDragOver(false);
    const raw = event.dataTransfer.getData('application/json');
    if (!raw) return;
    try { addToCloudBasket(JSON.parse(raw)); } catch {}
  }, [addToCloudBasket]);

  const handleCloudBasketDragOver = (event) => { event.preventDefault(); setCloudBasketDragOver(true); };
  const handleCloudBasketDragLeave = () => setCloudBasketDragOver(false);

  const handleDragOver = (e) => { e.preventDefault(); setIsDragOver(true); };
  const handleDragLeave = () => setIsDragOver(false);

  const handleTerminalPathDrop = useCallback(event => {
    event.preventDefault();
    const droppedPath = pathFromDataTransfer(event.dataTransfer);
    if (!droppedPath || !droppedPath.startsWith('/') || droppedPath.startsWith('__')) return;
    const base = terminalCommand.trim() || 'ls -lah';
    const next = `${base} ${quoteTerminalPath(droppedPath)}`;
    setTerminalCommand(next);
    setTerminalCursor(next.length);
    setTerminalHistoryIndex(-1);
    setTerminalSuggestionDismissed(false);
  }, [terminalCommand]);

  const handleTerminalPathDragOver = useCallback(event => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }, []);

  // The pane keeps a scrollback like a real terminal: results accumulate instead
  // of replacing each other, and only `clear` empties it. Bounded so a long
  // session cannot grow without limit.
  const appendTerminalOutput = useCallback(text => {
    setTerminalOutput(previous => {
      const next = previous ? `${previous}\n\n${text}` : text;
      return next.length > TERMINAL_LOG_LIMIT ? next.slice(next.length - TERMINAL_LOG_LIMIT) : next;
    });
  }, []);

  const runTerminalCommand = useCallback(async (commandOverride) => {
    if (terminalBusy) return;
    const enteredCommand = String(commandOverride ?? terminalCommand).trim();
    if (!enteredCommand) return;
    const adminShape = /^(?:touch|mkdir -p|rm|mv|cp -R|ln -s)\s/.test(enteredCommand);

    // Admin writes need an unlocked session. Open the password prompt instead of
    // sending the command to be rejected by the read-only allowlist.
    if (adminShape && !terminalAdminMode) {
      setTerminalPendingAdminCommand(enteredCommand);
      setTerminalAdminPassword('');
      setTerminalAdminError('Enter your macOS password to run this admin command.');
      setTerminalAdminPromptOpen(true);
      setTerminalSuggestionDismissed(true);
      return;
    }

    if (terminalAdminMode && adminShape) {
      const destructive = /^(?:rm|mv|cp -R|ln -s)\s/.test(enteredCommand);
      // Confirm destructive writes, and any write whose target looks outside the
      // current folder (absolute, `~`, or `..`). Targets may leave the folder now.
      const leavesFolder = /(?:^|\s)(?:\/|~|\.\.(?:\/|\s|$))/.test(enteredCommand);
      if (destructive || leavesFolder) {
        const confirmed = window.confirm(`Run this admin filesystem command?\n\n${enteredCommand}\n\nTargets outside the current folder are allowed on mounted drives; protected system paths are refused.`);
        if (!confirmed) return;
      }
    }

    setTerminalCommand('');
    setTerminalCursor(0);
    setTerminalHistoryIndex(-1);
    setTerminalHistory(previous => (previous[previous.length - 1] === enteredCommand
      ? previous
      : [...previous, enteredCommand].slice(-100)));
    if (enteredCommand === 'clear') {
      setTerminalOutput('');
      return;
    }
    if (!window.electronAPI?.terminalRunSafe) return;
    setTerminalBusy(true);
    const cwd = currentViewNode?.type === 'directory' && !currentViewNode.path?.startsWith('__')
      ? currentViewNode.path
      : undefined;
    try {
      const result = await window.electronAPI.terminalRunSafe(enteredCommand, cwd, terminalAdminMode);
      if (result?.needsAdmin) {
        // The cached sudo credential expired. Drop admin mode, keep the command,
        // and ask for the password again; the effect below re-runs it on unlock.
        setTerminalAdminMode(false);
        setTerminalPendingAdminCommand(enteredCommand);
        setTerminalCommand(enteredCommand);
        setTerminalCursor(enteredCommand.length);
        setTerminalAdminPassword('');
        setTerminalAdminError('Administrator authorization expired. Enter your macOS password again.');
        setTerminalAdminPromptOpen(true);
        appendTerminalOutput(`$ ${enteredCommand}\n${result.error || 'Administrator authorization expired. Enter your macOS password again.'}`);
        return;
      }
      const header = `$ ${result?.command || enteredCommand}${result?.cwd ? `  [${result.cwd}]` : ''}`;
      const output = [result?.stdout, result?.stderr ? `stderr:\n${result.stderr}` : '', result?.error ? `error: ${result.error}` : '']
        .filter(Boolean)
        .join('\n');
      // A silent success (mv, cp, touch) must not look like a no-op or a failure.
      const quiet = result?.ok ? '✓ done' : '(no output)';
      appendTerminalOutput(`${header}\n${output || quiet}`);
      if (adminShape && result?.ok) setTerminalWriteTick(previous => previous + 1);
    } catch (error) {
      appendTerminalOutput(`error: ${error.message}`);
    } finally {
      setTerminalBusy(false);
    }
  }, [appendTerminalOutput, currentViewNode, terminalAdminMode, terminalBusy, terminalCommand]);

  // Run the command that triggered the password prompt once the session unlocks.
  useEffect(() => {
    if (!terminalAdminMode || !terminalPendingAdminCommand) return;
    const pending = terminalPendingAdminCommand;
    setTerminalPendingAdminCommand(null);
    void runTerminalCommand(pending);
  }, [terminalAdminMode, terminalPendingAdminCommand, runTerminalCommand]);

  // ── Terminal predictive typing (paths, commands, flags, history) ────────────
  const terminalCwd = currentViewNode?.type === 'directory' && currentViewNode.path && !currentViewNode.path.startsWith('__')
    ? currentViewNode.path
    : null;
  const terminalCompletions = useMemo(() => {
    if (!terminalOpen) {
      return { suggestions: [], ghost: '', current: { text: '', start: 0, end: 0 }, atEnd: true, pathQuery: null };
    }
    const base = completionFor({
      input: terminalCommand,
      cursor: terminalCursor,
      tree: scannedTree,
      cwd: terminalCwd,
      home: userHome,
      presets: TERMINAL_COMMAND_PRESETS,
      adminPresets: TERMINAL_ADMIN_COMMAND_PRESETS,
      adminMode: terminalAdminMode,
      // Paths outside the scanned tree use the on-demand listing cache.
      externalEntriesFor: dirPath => terminalDirCache[dirPath]?.entries,
      // The ghost previews whatever is highlighted in the dropdown.
      highlightIndex: terminalSuggestionIndex
    });
    const atEnd = terminalCursor >= terminalCommand.length;
    // A path/command/flag prediction wins; otherwise predict from history.
    const ghost = terminalSuggestionDismissed
      ? ''
      : base.ghost || (base.suggestions.length === 0 && atEnd ? historySuggestion(terminalHistory, terminalCommand) : '');
    return { ...base, ghost };
  }, [terminalOpen, terminalCommand, terminalCursor, scannedTree, terminalCwd, userHome, terminalAdminMode, terminalHistory, terminalSuggestionDismissed, terminalDirCache, terminalSuggestionIndex]);

  // Fetch a directory listing for a path the scan tree does not contain (e.g. a
  // destination on another volume). Debounced and cached per directory.
  const terminalExternalDirPath = terminalCompletions.pathQuery && !terminalCompletions.pathQuery.node
    ? terminalCompletions.pathQuery.dirPath
    : null;
  useEffect(() => {
    if (!terminalOpen || !terminalExternalDirPath) return undefined;
    if (terminalDirCache[terminalExternalDirPath] || terminalDirLoadingRef.current.has(terminalExternalDirPath)) return undefined;
    if (!window.electronAPI?.listDirectory) return undefined;
    const dirPath = terminalExternalDirPath;
    const timer = window.setTimeout(() => {
      terminalDirLoadingRef.current.add(dirPath);
      Promise.resolve(window.electronAPI.listDirectory(dirPath))
        .then(result => {
          setTerminalDirCache(current => ({
            ...current,
            [dirPath]: result && result.ok !== false
              ? { ok: true, entries: Array.isArray(result.entries) ? result.entries : [] }
              : { ok: false, entries: [] }
          }));
        })
        .catch(() => setTerminalDirCache(current => ({ ...current, [dirPath]: { ok: false, entries: [] } })))
        .finally(() => { terminalDirLoadingRef.current.delete(dirPath); });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [terminalOpen, terminalExternalDirPath, terminalDirCache]);

  const terminalSuggestionsOpen = terminalInputFocused
    && !terminalSuggestionDismissed
    && terminalCompletions.suggestions.length > 0;
  const terminalActiveSuggestion = Math.min(
    terminalSuggestionIndex,
    Math.max(0, terminalCompletions.suggestions.length - 1)
  );
  const terminalGhost = terminalInputFocused ? terminalCompletions.ghost : '';

  // Keep the highlighted option visible while walking a long list with ↑/↓.
  useEffect(() => {
    if (!terminalSuggestionsOpen) return;
    terminalActiveOptionRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [terminalActiveSuggestion, terminalSuggestionsOpen]);

  // Clear the local undo history when the drawer closes.
  useEffect(() => {
    if (terminalOpen) return;
    terminalUndoRef.current = [];
    terminalLastEditRef.current = 0;
    setTerminalExpanded(false);
  }, [terminalOpen]);

  // Keep the scrollback pinned to the newest output, as a terminal does.
  useEffect(() => {
    const node = terminalOutputRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [terminalOutput, terminalExpanded, terminalOpen]);

  // Commands survive a restart: only the command lines themselves are stored.
  useEffect(() => {
    saveTerminalHistory(terminalHistoryStorage(), terminalHistory);
  }, [terminalHistory]);

  const syncTerminalCaret = useCallback(caret => {
    window.requestAnimationFrame(() => {
      const input = terminalInputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(caret, caret);
      setTerminalCursor(caret);
    });
  }, []);

  const pushTerminalUndo = useCallback((value, cursor) => {
    const stack = terminalUndoRef.current;
    stack.push({ value, cursor });
    if (stack.length > 100) stack.shift();
  }, []);

  // Coalesce rapid typing into one undo step; a predictive insertion pushes its
  // own step so ⌘Z removes exactly what it inserted.
  const recordTypingUndo = useCallback((value, cursor) => {
    const now = Date.now();
    if (now - terminalLastEditRef.current < 800 && terminalUndoRef.current.length > 0) {
      terminalLastEditRef.current = now;
      return;
    }
    pushTerminalUndo(value, cursor);
    terminalLastEditRef.current = now;
  }, [pushTerminalUndo]);

  const acceptTerminalSuggestion = useCallback((index = 0) => {
    const suggestion = terminalCompletions.suggestions[index];
    if (!suggestion) return;
    const { start, end } = terminalCompletions.current;
    const next = `${terminalCommand.slice(0, start)}${suggestion.value}${terminalCommand.slice(end)}`;
    const caret = start + suggestion.value.length;
    pushTerminalUndo(terminalCommand, terminalCursor);
    terminalLastEditRef.current = 0;
    setTerminalCommand(next);
    setTerminalHistoryIndex(-1);
    setTerminalSuggestionIndex(0);
    setTerminalSuggestionDismissed(false);
    syncTerminalCaret(caret);
  }, [terminalCommand, terminalCursor, terminalCompletions, syncTerminalCaret, pushTerminalUndo]);

  const acceptTerminalGhost = useCallback(() => {
    if (!terminalCompletions.ghost) return;
    const next = `${terminalCommand}${terminalCompletions.ghost}`;
    pushTerminalUndo(terminalCommand, terminalCursor);
    terminalLastEditRef.current = 0;
    setTerminalCommand(next);
    setTerminalHistoryIndex(-1);
    setTerminalSuggestionIndex(0);
    syncTerminalCaret(next.length);
  }, [terminalCommand, terminalCursor, terminalCompletions.ghost, syncTerminalCaret, pushTerminalUndo]);

  const handleTerminalCommandKeyDown = useCallback((event) => {
    const suggestions = terminalCompletions.suggestions;
    const open = terminalInputFocused && !terminalSuggestionDismissed && suggestions.length > 0;

    // ⌘Z / Ctrl+Z undoes the last edit here (including a predictive insertion);
    // it must not fall through to the app-level shortcut.
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && String(event.key).toLowerCase() === 'z') {
      const previous = terminalUndoRef.current.pop();
      if (previous) {
        event.preventDefault();
        event.stopPropagation();
        terminalLastEditRef.current = 0;
        setTerminalCommand(previous.value);
        setTerminalCursor(previous.cursor);
        setTerminalSuggestionDismissed(false);
        syncTerminalCaret(previous.cursor);
        return;
      }
    }
    if (event.key === 'Tab') {
      event.preventDefault();
      if (open) acceptTerminalSuggestion(terminalActiveSuggestion);
      else acceptTerminalGhost();
      return;
    }
    // → and ← stay cursor navigation inside the field: only Tab accepts a
    // prediction, so editing a line with the arrows cannot insert anything.
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      // Keep the drawer open: Escape here only collapses the prediction list.
      event.stopPropagation();
      setTerminalSuggestionDismissed(true);
      setTerminalSuggestionIndex(0);
      return;
    }
    // ↑/↓ walk the suggestion list when it is open; otherwise they walk history.
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && open) {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setTerminalSuggestionIndex(index => (index + delta + suggestions.length) % suggestions.length);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      void runTerminalCommand();
      return;
    }
    if (event.key === 'ArrowUp' && terminalHistory.length > 0) {
      event.preventDefault();
      const nextIndex = terminalHistoryIndex < 0
        ? terminalHistory.length - 1
        : Math.max(0, terminalHistoryIndex - 1);
      const nextCommand = terminalHistory[nextIndex] || '';
      setTerminalHistoryIndex(nextIndex);
      setTerminalCommand(nextCommand);
      setTerminalCursor(nextCommand.length);
      return;
    }
    if (event.key === 'ArrowDown' && terminalHistoryIndex >= 0) {
      event.preventDefault();
      const nextIndex = terminalHistoryIndex + 1;
      const past = nextIndex >= terminalHistory.length;
      const nextCommand = past ? '' : (terminalHistory[nextIndex] || '');
      setTerminalHistoryIndex(past ? -1 : nextIndex);
      setTerminalCommand(nextCommand);
      setTerminalCursor(nextCommand.length);
    }
  }, [runTerminalCommand, terminalHistory, terminalHistoryIndex, terminalCompletions, terminalInputFocused, terminalSuggestionDismissed, terminalActiveSuggestion, acceptTerminalSuggestion, acceptTerminalGhost, syncTerminalCaret]);

  const authorizeTerminalAdmin = useCallback(async () => {
    if (!window.electronAPI?.terminalAuthorizeAdmin || !terminalAdminPassword) return;
    setTerminalAdminError(null);
    const result = await window.electronAPI.terminalAuthorizeAdmin(terminalAdminPassword);
    setTerminalAdminPassword('');
    if (result?.ok) {
      setTerminalAdminMode(true);
      setTerminalAdminPromptOpen(false);
      appendTerminalOutput('Administrator mode enabled for this app session.\nOnly allowlisted commands are available.');
    } else {
      setTerminalAdminError(result?.error || 'Administrator authentication failed.');
    }
  }, [appendTerminalOutput, terminalAdminPassword]);

  const revokeTerminalAdmin = useCallback(async () => {
    await window.electronAPI?.terminalRevokeAdmin?.();
    setTerminalAdminMode(false);
    setTerminalAdminPromptOpen(false);
    setTerminalAdminPassword('');
    setTerminalAdminError(null);
    setTerminalPendingAdminCommand(null);
  }, []);

  const handleEjectDrive = useCallback(async drive => {
    if (!drive?.isEjectable || !window.electronAPI?.ejectDrive || ejectingDriveKey) return;
    const confirmed = window.confirm(`Eject “${drive.name}”? Make sure no files are in use.`);
    if (!confirmed) return;
    const driveKey = getDriveKey(drive);
    setEjectingDriveKey(driveKey);
    setDriveMenuKey(null);
    try {
      const result = await window.electronAPI.ejectDrive(drive.mount);
      if (result?.ok) {
        setDrives(current => current.filter(item => getDriveKey(item) !== driveKey));
        setScanNotice({ title: 'Volume ejected', body: `${drive.name} was safely ejected.` });
      } else {
        window.alert(result?.error || 'The volume could not be ejected.');
      }
    } catch (error) {
      window.alert(error.message || 'The volume could not be ejected.');
    } finally {
      setEjectingDriveKey(null);
    }
  }, [ejectingDriveKey]);

  const refreshCurrentFolder = useCallback(async () => {
    if (!window.electronAPI || !currentViewNode?.path || currentViewNode.path.startsWith('__') || refreshing) return false;
    const currentPath = currentViewNode.path;
    const scanPath = currentPath === '/System' ? (currentDrive?.scanPath || currentDrive?.mount) : currentPath;
    if (!scanPath) return false;

    setRefreshing(true);
    setNodeLoading(true);
    setScanError(null);
    try {
      const isFullDriveRefresh = scanPath === (currentDrive?.scanPath || currentDrive?.mount);
      const includePackageContents = Boolean(packageContentsShown[currentPath]);
      // The size this view already has is the honest denominator for a re-scan:
      // the scanner walks the same tree again, so progress tracks the work it
      // actually has to redo instead of being measured against the whole disk.
      const knownBytes = currentViewNode?.size;
      const expectedBytes = Number.isFinite(knownBytes) && knownBytes > 0 ? knownBytes : null;
      const refreshStartedAt = performance.now();
      const result = isFullDriveRefresh
        ? await window.electronAPI.scanDirectory(scanPath, 10, null, cloudModeRef.current, expectedBytes, false)
        : await window.electronAPI.scanSubdir(scanPath, includePackageContents, cloudModeRef.current, null, false, expectedBytes);
      recordPerfEvent('ipc.refresh', performance.now() - refreshStartedAt, { path: scanPath, fullDrive: isFullDriveRefresh });
      if (!result?.tree) throw new Error(result?.error || 'Refresh returned no tree');

      const refreshedTree = result.tree;
      if (isFullDriveRefresh) {
        refreshedTree.name = currentDrive?.name || refreshedTree.name;
      } else {
        refreshedTree.name = currentViewNode.name || refreshedTree.name;
      }
      const nextMasterTree = isFullDriveRefresh
        ? refreshedTree
        : updateNodeInTree(scannedTree, currentPath, refreshedTree);
      setScannedTree(nextMasterTree);
      const refreshedChain = getNodeChain(nextMasterTree, currentPath);
      setNavStack(refreshedChain.length ? refreshedChain : [nextMasterTree]);
      setFocusedNode(resolveByPath(nextMasterTree, currentPath) || refreshedTree);
      setTreeSelectionPath(null);
      setHoveredNode(null);
      setHighlightedPath(null);
      setScanError(null);
      return true;
    } catch (error) {
      setScanError(`Refresh could not be completed: ${error.message}`);
      return false;
    } finally {
      setNodeLoading(false);
      setRefreshing(false);
    }
  }, [currentDrive, currentViewNode, packageContentsShown, refreshing, scannedTree]);

  // A Terminal write changed the filesystem: rescan the open folder so the
  // content tree, the sunburst and the prediction list all match it right away.
  // (The watcher can lag, and a move reports the item's old path only.)
  useEffect(() => {
    if (!terminalWriteTick || handledTerminalWriteRef.current === terminalWriteTick) return;
    handledTerminalWriteRef.current = terminalWriteTick;
    setTerminalDirCache({});
    void refreshCurrentFolder();
  }, [terminalWriteTick, refreshCurrentFolder]);

  // ── Move & Symlink ─────────────────────────────────────────────────────────
  // Pick a destination in the native folder panel, then move there and leave a
  // symlink behind. Confirmed first, and undoable from the toast.
  const handleMoveAndSymlink = useCallback(async item => {
    if (!item?.path || !window.electronAPI?.chooseFolder || !window.electronAPI?.moveAndSymlink) return;
    setContextMenu(null);
    setContextOpenWith(null);
    const pick = await window.electronAPI.chooseFolder(
      `Move “${item.name}” to…`,
      pathDirname(item.path) || undefined
    );
    if (pick?.cancelled) return;
    if (!pick?.ok || !pick?.folder?.mount) {
      window.alert(pick?.error || 'A destination folder could not be selected.');
      return;
    }
    const destination = pick.folder.mount;
    const confirmed = window.confirm(
      `Move “${item.name}” to “${pick.folder.name}”?\n\n`
      + `A symlink will be left at the original location so anything that still uses it keeps working:\n${item.path}\n\n`
      + 'The move is reversible: use Undo in the toast right after it.'
    );
    if (!confirmed) return;

    setMoveSymlinkBusy({ name: item.name });
    try {
      const result = await window.electronAPI.moveAndSymlink(item.path, destination);
      if (!result?.ok) {
        window.alert(result?.error || 'The item could not be moved.');
        return;
      }
      setMoveSymlinkUndo({ from: result.from, to: result.to, name: item.name });
      setTerminalDirCache({});
      await refreshCurrentFolder();
    } catch (error) {
      window.alert(error?.message || 'The item could not be moved.');
    } finally {
      setMoveSymlinkBusy(null);
    }
  }, [refreshCurrentFolder]);

  const handleUndoMoveAndSymlink = useCallback(async () => {
    const pending = moveSymlinkUndo;
    if (!pending || !window.electronAPI?.undoMoveAndSymlink) return;
    setMoveSymlinkUndo(null);
    const result = await window.electronAPI.undoMoveAndSymlink(pending.from, pending.to);
    if (!result?.ok) {
      window.alert(result?.error || 'The undo could not be completed.');
      return;
    }
    setTerminalDirCache({});
    setScanNotice({ title: 'Move undone', body: `“${pending.name}” is back in its original folder.` });
    window.setTimeout(() => setScanNotice(null), 5200);
    await refreshCurrentFolder();
  }, [moveSymlinkUndo, refreshCurrentFolder]);

  // The undo window is deliberately short-lived and tied to the last move only.
  useEffect(() => {
    if (!moveSymlinkUndo) return undefined;
    const timer = window.setTimeout(() => setMoveSymlinkUndo(null), 30000);
    return () => window.clearTimeout(timer);
  }, [moveSymlinkUndo]);

  // ── Pane resizing: chart ↔ file list ↔ inspector ───────────────────────────
  const startPaneDrag = useCallback((kind, event) => {
    const area = scanAreaRef.current;
    if (!area) return;
    const rect = area.getBoundingClientRect();
    paneDragRef.current = {
      kind,
      startX: event.clientX,
      startShare: paneLayout.chartShare,
      startInspector: paneLayout.inspector,
      available: Math.max(1, rect.width - (detailsOpen ? paneLayout.inspector : 0) - 12),
      containerWidth: rect.width
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }, [detailsOpen, paneLayout.chartShare, paneLayout.inspector]);

  useEffect(() => {
    const move = event => {
      const drag = paneDragRef.current;
      if (!drag) return;
      if (drag.kind === 'chart') {
        const next = drag.startShare + (event.clientX - drag.startX) / drag.available;
        setPaneLayout(previous => ({
          ...previous,
          chartShare: Math.min(PANE_CHART_MAX, Math.max(PANE_CHART_MIN, next))
        }));
        return;
      }
      const ceiling = Math.max(PANE_INSPECTOR_MIN + 60, Math.min(PANE_INSPECTOR_MAX, drag.containerWidth * 0.5));
      const next = drag.startInspector - (event.clientX - drag.startX);
      setPaneLayout(previous => ({
        ...previous,
        inspector: Math.min(ceiling, Math.max(PANE_INSPECTOR_MIN, next))
      }));
    };
    const stop = () => { paneDragRef.current = null; };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    };
  }, []);

  // Keyboard path for the same two dividers, so they work without a pointer.
  const resizePaneWithKey = useCallback((kind, event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = event.key === 'ArrowRight' ? 1 : -1;
    if (kind === 'chart') {
      setPaneLayout(previous => ({
        ...previous,
        chartShare: Math.min(PANE_CHART_MAX, Math.max(PANE_CHART_MIN, previous.chartShare + step * 0.02))
      }));
      return;
    }
    setPaneLayout(previous => ({
      ...previous,
      inspector: Math.min(PANE_INSPECTOR_MAX, Math.max(PANE_INSPECTOR_MIN, previous.inspector - step * 16))
    }));
  }, []);

  // macOS asks before each protected folder (Downloads, Desktop, Documents)
  // until the app is granted Full Disk Access — surface the one-time fix instead
  // of letting the system dialog appear on every scan.
  useEffect(() => {
    if (!window.electronAPI?.getPermissionStatus) return undefined;
    let cancelled = false;
    Promise.resolve(window.electronAPI.getPermissionStatus())
      .then(status => { if (!cancelled && status) setPermissionStatus(status); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  const showPermissionHint = permissionStatus?.fullDiskAccess === 'not-granted' && !permissionHintDismissed;

  // Mirror the scan percentage on the Dock icon, throttled: the scanner emits
  // progress far more often than the tile needs to redraw, and the bar only
  // needs to move visibly. Cleared the moment the scan stops. The bar follows the
  // theme: the system accent colour normally, the Matrix green when that theme is
  // active, so a theme switch mid-scan re-sends the same value in the new colour.
  const dockProgressRef = useRef({ value: null, at: 0, color: null });
  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.setDockProgress) return;
    const clear = () => {
      if (dockProgressRef.current.value === null) return;
      dockProgressRef.current = { value: null, at: 0, color: null };
      void api.setDockProgress(null, null);
    };
    if (!loading) {
      clear();
      return;
    }
    const percent = Number(scanProgress.percent);
    // An unknown total (the first scan of a folder) has no honest percentage.
    // Show a thin sliver — the same "working, total unknown" language as the
    // window's indeterminate bar — instead of a bar parked at 0 or no bar at all.
    const indeterminate = !Number.isFinite(percent) || percent < 0;
    const next = indeterminate ? 0.04 : Math.min(1, Math.max(0, percent / 100));
    const color = themeAccent;
    const previous = dockProgressRef.current;
    const now = Date.now();
    const sameLook = previous.color === color;
    if (sameLook && previous.value !== null) {
      const delta = Math.abs(next - previous.value);
      // Skip only small, rapid movement. A visible jump must land at once: the
      // first real percentage after an indeterminate scan is exactly that.
      if (delta < 0.02) return;
      if (delta < 0.06 && now - previous.at < 200) return;
    }
    dockProgressRef.current = { value: next, at: now, color };
    void api.setDockProgress(next, color);
  }, [loading, scanProgress.percent, themeAccent]);

  const applyOptimisticTrashRemoval = useCallback(paths => {
    const sourceTree = folderWatchTreeRef.current || scannedTree;
    const result = removePathsFromTree(sourceTree, paths);
    if (!result.changed) return result;

    const nextTree = result.tree;
    folderWatchTreeRef.current = nextTree;
    setScannedTree(nextTree);
    setNavStack(previous => previous.map(node => resolveByPath(nextTree, node.path) || node));
    setFocusedNode(previous => previous?.path ? resolveByPath(nextTree, previous.path) || null : previous);
    setHoveredNode(previous => previous?.path ? resolveByPath(nextTree, previous.path) || null : previous);
    setPointerNode(previous => previous?.path ? resolveByPath(nextTree, previous.path) || null : previous);
    setHighlightedPath(previous => previous && resolveByPath(nextTree, previous) ? previous : null);
    setTreeSelectionPath(previous => previous && resolveByPath(nextTree, previous) ? previous : null);
    recordPerfInstant('collector.optimistic-removal', {
      removedCount: result.removedCount,
      removedBytes: result.removedBytes,
      paths: paths.slice(0, 40)
    });
    return result;
  }, [scannedTree]);

  // ── Cloud basket → Move to the provider's Trash ────────────────────────────
  const removeCloudTrashedFromTree = useCallback((paths, sourceTree) => {
    const result = removePathsFromTree(sourceTree, paths);
    if (!result.changed) return;
    setScannedTree(result.tree);
    setNavStack(previous => previous.map(node => resolveByPath(result.tree, node.path) || node));
    setFocusedNode(previous => previous?.path ? resolveByPath(result.tree, previous.path) || null : previous);
    setHoveredNode(null);
    setPointerNode(null);
    setHighlightedPath(null);
    setTreeSelectionPath(null);
  }, []);

  const openCloudTrashConfirm = () => {
    if (!cloudBasket.length || cloudTrashRunning) return;
    setCloudTrashResult(null);
    setCloudTrashConfirm({ typed: '' });
  };

  const cancelCloudTrash = useCallback(async () => {
    const requestId = cloudTrashRequestRef.current;
    if (!requestId) return;
    try { await window.electronAPI?.cancelScan?.(requestId); } catch {}
  }, []);

  const confirmCloudTrash = useCallback(async () => {
    if (!cloudBasket.length || cloudTrashRunning) return;
    // Two-step gate: the typed count must match exactly before anything runs.
    if (String(cloudTrashConfirm?.typed ?? '').trim() !== String(cloudBasket.length)) return;
    const items = cloudBasket.map(item => ({
      path: item.path,
      name: item.name,
      size: Number(item.size) || 0
    }));
    const requestId = `cloud-trash-${Date.now()}-${++scanRequestSequenceRef.current}`;
    cloudTrashRequestRef.current = requestId;
    setCloudTrashConfirm(null);
    setCloudTrashRunning(true);
    setCloudTrashResult(null);
    setCloudTrashProgress({ done: 0, total: items.length, currentName: '', failed: 0 });
    try {
      const result = await window.electronAPI?.trashCloudItems?.(items, requestId);
      const results = Array.isArray(result?.results) ? result.results : [];
      setCloudTrashResult({
        succeeded: Number(result?.succeeded) || 0,
        failed: Number(result?.failed) || 0,
        canceled: Boolean(result?.canceled),
        error: result?.error || null,
        results
      });
      // Only confirmed removals leave the basket; failures stay staged for review.
      const succeededPaths = results.filter(entry => entry.success).map(entry => entry.path);
      // Staging undo does not cross a trash: once a batch runs, the pre-trash
      // snapshots are dropped so ⌘Z can never resurrect trashed items.
      cloudBasketUndoRef.current = [];
      setCloudBasket(current => current.filter(item => !succeededPaths.includes(item.path)));
      if (succeededPaths.length) removeCloudTrashedFromTree(succeededPaths, scannedTree);
      // NB: this deliberately does NOT recompute localBytes. Trashing does not free
      // local disk, so "on this Mac" is left as-is and never shown as reclaimed.
    } catch (error) {
      setCloudTrashResult({
        succeeded: 0,
        failed: items.length,
        canceled: false,
        error: String(error?.message || error),
        results: []
      });
    } finally {
      cloudTrashRequestRef.current = null;
      setCloudTrashRunning(false);
      setCloudTrashProgress(null);
    }
  }, [cloudBasket, cloudTrashConfirm, cloudTrashRunning, removeCloudTrashedFromTree, scannedTree]);

  useEffect(() => {
    if (!window.electronAPI) return undefined;
    const unsubscribe = window.electronAPI.onCloudTrashProgress?.(progress => {
      setCloudTrashProgress(progress);
    });
    return () => { unsubscribe?.(); };
  }, []);

  // ⌘Z / Ctrl+Z in cloud view only edits the staged list -- it can NEVER trigger a
  // trash or a restore. Skipped inside inputs and while the confirm dialog is up.
  useEffect(() => {
    if (!cloudView) return undefined;
    const onUndoKey = event => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
      if (String(event.key).toLowerCase() !== 'z') return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable) return;
      if (cloudTrashRunning || cloudTrashConfirm) return;
      if (!cloudBasketUndoRef.current.length) return;
      event.preventDefault();
      event.stopPropagation();
      undoCloudBasket();
    };
    window.addEventListener('keydown', onUndoKey, true);
    return () => window.removeEventListener('keydown', onUndoKey, true);
  }, [cloudView, cloudTrashRunning, cloudTrashConfirm, undoCloudBasket]);

  // The availability filters only exist in the cloud view. Clear them when we
  // leave it, so they cannot linger as an invisible constraint on a local scan.
  // (`usesLocalCloudSizes` and `matchesViewFilters` also refuse to act on
  // non-cloud nodes, so even a one-frame overlap is harmless.)
  useEffect(() => {
    if (cloudView) return;
    setViewOptions(options => (
      options.cloudOffline || options.cloudOnline
        ? { ...options, cloudOffline: false, cloudOnline: false }
        : options
    ));
  }, [cloudView]);

  // ── Countdown & Move to Trash ───────────────────────────────────────────────
  const startPurgeCountdown = () => {
    if (!collector.length || countdown !== null) return;
    setCountdown(6);
  };

  const cancelPurge = () => {
    if (countdownTimerRef.current) {
      clearTimeout(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    setCountdown(null);
  };

  const executePurgeAndRefresh = useCallback(async () => {
    setCountdown(null);
    const itemsToTrash = [...collector];
    if (!itemsToTrash.length) return;

    const paths = itemsToTrash.map(c => c.path);
  
    try {
      if (!window.electronAPI) {
        throw new Error('File operations require the Electron app');
      }

      const deleteResult = await window.electronAPI.deleteItems(paths);
      const results = Array.isArray(deleteResult?.results) ? deleteResult.results : [];
      if (results.length === 0) {
        throw new Error('No deletion result was returned by the Electron process');
      }
      const deletedPaths = new Set(results.filter(result => result.success).map(result => result.path));
      const failedResults = results.filter(result => !result.success);

      // Keep failed items visible and actionable; update the UI only for confirmed moves.
      setCollector(current => current.filter(item => !deletedPaths.has(item.path)));
      if (failedResults.length > 0) {
        const failedNames = failedResults.map(result => result.path).join(', ');
        alert(`Could not move ${failedResults.length} item(s) to Trash:\n${failedNames}`);
      } else {
        setCollectorExpanded(false);
      }

      // Update the cached tree immediately. The old implementation called
      // refreshCurrentFolder here; for a startup volume that is a full
      // scanDirectory walk over millions of entries, which caused the visible
      // "Loading folder…" pause. FSEvents will still reconcile later where a
      // watcher is active, while this optimistic delta keeps the UI responsive.
      if (deletedPaths.size > 0) applyOptimisticTrashRemoval([...deletedPaths]);

    } catch (e) {
      alert('Error moving items to Trash: ' + e.message);
    }
  }, [applyOptimisticTrashRemoval, collector]);

  useEffect(() => {
    if (countdown === null) return;

    if (countdown > 0) {
      countdownTimerRef.current = setTimeout(() => {
        setCountdown(current => current - 1);
      }, 1000);
      return () => clearTimeout(countdownTimerRef.current);
    }

    if (countdown === 0) executePurgeAndRefresh();
  }, [countdown, executePurgeAndRefresh]);

  // ── Context Menu ─────────────────────────────────────────────────────────────
  const handleQuickLook = useCallback(async (item, options = {}) => {
    if (!item?.path) return;
    if (!options.keyboardNavigation) {
      keyboardNavigationRef.current = false;
      quickLookKeyboardPriorityRef.current = false;
      setKeyboardNavigationActive(false);
    }
    if (item.type === 'special' || item.path === '__hidden__') {
      await openHiddenSpace(item);
      return;
    }
    if (item.archiveVirtual || item.path.startsWith('__') || !['file', 'directory', 'symlink'].includes(item.type)) return;
    if (!window.electronAPI?.quickLook) {
      alert('Quick Look is available in the Electron app only.');
      return;
    }
    if (quickLookPathRef.current === item.path) {
      const closed = await window.electronAPI.quickLookClose?.();
      if (closed?.closed) {
        quickLookPathRef.current = null;
        quickLookNodeRef.current = null;
        quickLookKeyboardPriorityRef.current = false;
        return;
      }
    }
    quickLookNodeRef.current = item;
    quickLookPathRef.current = item.path;
    const result = await window.electronAPI.quickLook(item.path);
    if (result?.closed || !result?.ok) {
      quickLookPathRef.current = null;
      quickLookNodeRef.current = null;
    }
    if (!result?.ok) alert(result?.error || 'Quick Look could not open this file');
  }, [openHiddenSpace]);

  useEffect(() => {
    const onPointerMove = event => {
      if (event.pointerType && event.pointerType !== 'mouse') return;
      if (!keyboardNavigationRef.current && !quickLookKeyboardPriorityRef.current) return;
      keyboardNavigationRef.current = false;
      quickLookKeyboardPriorityRef.current = false;
      setKeyboardNavigationActive(false);
    };
    window.addEventListener('pointermove', onPointerMove, true);
    return () => window.removeEventListener('pointermove', onPointerMove, true);
  }, []);

  useEffect(() => {
    const onKeyDown = event => {
      if (event.key !== ' ' || event.repeat || viewState !== 'scan' || loading || nodeLoading) return;
      const target = event.target;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable) return;
      if (target instanceof HTMLButtonElement && !target.closest('.legend-row, .sunburst-stage, .content-tree-row')) return;
      event.preventDefault();
      if (quickLookPathRef.current) {
        recordPerfInstant('quick-look.space-close', {
          path: quickLookPathRef.current,
          focusedPath: arrowStateRef.current.focusedNode?.path || null,
          pointerPath: arrowStateRef.current.pointerNode?.path || null,
          keyboardPriority: Boolean(keyboardNavigationRef.current || quickLookKeyboardPriorityRef.current)
        });
        void window.electronAPI?.quickLookClose?.();
        quickLookPathRef.current = null;
        quickLookNodeRef.current = null;
        quickLookKeyboardPriorityRef.current = false;
        return;
      }
      const arrowState = arrowStateRef.current;
      const keyboardOwnsSelection = keyboardNavigationRef.current || quickLookKeyboardPriorityRef.current || keyboardNavigationActive;
      const candidate = keyboardOwnsSelection
        ? (quickLookNodeRef.current || arrowState.focusedNode || arrowState.pointerNode || pointerNode)
        : (arrowState.pointerNode || pointerNode || arrowState.focusedNode);
      recordPerfInstant('quick-look.space-open-target', {
        path: candidate?.path || null,
        source: keyboardOwnsSelection ? 'keyboard-selection' : 'pointer-or-focus-selection',
        focusedPath: arrowState.focusedNode?.path || null,
        pointerPath: arrowState.pointerNode?.path || null,
        highlightedPath: arrowState.highlightedPath || null
      });
      if (!candidate || candidate.archiveVirtual || !['file', 'directory', 'symlink'].includes(candidate.type)) return;
      void handleQuickLook(candidate, { keyboardNavigation: keyboardOwnsSelection });
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleQuickLook, keyboardNavigationActive, loading, nodeLoading, pointerNode, viewState]);

  useEffect(() => {
    const activePath = quickLookPathRef.current;
    const candidate = pointerNode;
    if (keyboardNavigationRef.current || quickLookKeyboardPriorityRef.current) return undefined;
    if (!activePath || !candidate?.path || candidate.path === activePath || candidate.archiveVirtual || candidate.path.startsWith('__')) return undefined;
    if (!['file', 'directory', 'symlink'].includes(candidate.type) || !window.electronAPI?.quickLook) return undefined;
    const requestId = ++quickLookFollowRequestRef.current;
    const timer = window.setTimeout(async () => {
      if (requestId !== quickLookFollowRequestRef.current || quickLookPathRef.current !== activePath) return;
      const result = await window.electronAPI.quickLook(candidate.path);
      if (requestId !== quickLookFollowRequestRef.current) return;
      if (result?.ok && quickLookPathRef.current === activePath) quickLookPathRef.current = candidate.path;
    }, 120);
    return () => window.clearTimeout(timer);
  }, [pointerNode]);

  const transformAssistantResult = useCallback(async mode => {
    if (!window.electronAPI?.askSiriTransform || !assistantResult?.output || assistantTransformMode) return;
    setAssistantTransformMode(mode);
    setAssistantTransformError(null);
    setAssistantCopied(false);
    try {
      const result = await window.electronAPI.askSiriTransform(mode, assistantResult.output, assistantItem?.name);
      if (!result?.ok || !result.output) throw new Error(result?.error || 'The Shortcut returned no formatted text.');
      const output = normalizeAssistantOutput(result.output, mode);
      setAssistantResult(previous => ({ ...previous, ...result, output, ok: true }));
    } catch (error) {
      setAssistantTransformError(error.message || 'Ask Siri could not reformat this answer.');
    } finally {
      setAssistantTransformMode(null);
    }
  }, [assistantItem?.name, assistantResult?.output, assistantTransformMode]);

  const copyAssistantResult = useCallback(async () => {
    const text = assistantResult?.output;
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        textarea.remove();
      }
      setAssistantCopied(true);
      window.setTimeout(() => setAssistantCopied(false), 1800);
    } catch {
      setAssistantCopied(false);
    }
  }, [assistantResult?.output]);

  const handleChartNeedChildren = useCallback((node) => {
    const liveNode = resolveByPath(scannedTree, node.path) || node;
    if (liveNode.children?.length) return;
    return enrichNode(liveNode);
  }, [enrichNode, scannedTree]);

  const handleContextMenu = (e, item) => {
    e.preventDefault();
    e.stopPropagation();
    if (!item || !item.path || item.path.startsWith('__') || item.archiveVirtual) return;
    setContextOpenWith(null);
    setContextMenu({
      x: Math.min(e.clientX, Math.max(8, window.innerWidth - 310)),
      y: e.clientY,
      anchorX: e.clientX,
      anchorY: e.clientY,
      item
    });
  };

  useLayoutEffect(() => {
    if (!contextMenu || !contextMenuRef.current) return;
    const rect = contextMenuRef.current.getBoundingClientRect();
    const margin = 8;
    const anchorX = Number.isFinite(contextMenu.anchorX) ? contextMenu.anchorX : contextMenu.x;
    const anchorY = Number.isFinite(contextMenu.anchorY) ? contextMenu.anchorY : contextMenu.y;
    const nextX = Math.min(Math.max(margin, anchorX), Math.max(margin, window.innerWidth - rect.width - margin));
    const fitsBelow = anchorY + rect.height <= window.innerHeight - margin;
    const nextY = fitsBelow
      ? Math.max(margin, anchorY)
      : Math.max(margin, anchorY - rect.height);
    if (Math.abs(nextX - contextMenu.x) < 1 && Math.abs(nextY - contextMenu.y) < 1) return;
    setContextMenu(previous => previous ? { ...previous, x: nextX, y: nextY } : previous);
  }, [contextMenu, contextOpenWith?.loading, contextOpenWith?.apps?.length]);

  const handleContextGetInfo = async item => {
    const result = await window.electronAPI?.finderGetInfo?.(item.path);
    if (!result?.ok) alert(result?.error || 'Finder Get Info could not open. Check Finder Automation permission in System Settings.');
    setContextMenu(null);
    setContextOpenWith(null);
  };

  const handleContextOpenWith = async item => {
    const requestId = ++contextOpenWithRequestRef.current;
    if (contextOpenWith?.path === item.path) {
      setContextOpenWith(null);
      return;
    }
    setContextOpenWith({ path: item.path, loading: true, apps: [] });
    const result = await window.electronAPI?.getOpenWithApps?.(item.path);
    if (requestId !== contextOpenWithRequestRef.current) return;
    setContextOpenWith({ path: item.path, loading: false, apps: result?.apps || [] });
  };

  useEffect(() => {
    const onEscape = event => {
      if (event.key !== 'Escape') return;
      const resetFocus = () => window.requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
      });
      const closeAndStop = () => {
        event.preventDefault();
        event.stopPropagation();
        resetFocus();
      };

      if (onboardingOpen) {
        completeOnboarding();
        closeAndStop();
        return;
      }
      if (loading && activeScanRequestRef.current) {
        void cancelActiveScan();
        closeAndStop();
        return;
      }
      if (terminalAdminPromptOpen) {
        setTerminalAdminPromptOpen(false);
        setTerminalAdminPassword('');
        setTerminalAdminError(null);
        closeAndStop();
        return;
      }
      if (hiddenSpaceAdminPromptOpen) {
        setHiddenSpaceAdminPromptOpen(false);
        setHiddenSpaceAdminPassword('');
        setHiddenSpaceAdminError(null);
        hiddenSpacePendingNodeRef.current = null;
        closeAndStop();
        return;
      }
      if (contextMenu) {
        setContextMenu(null);
        setContextOpenWith(null);
        closeAndStop();
        return;
      }
      if (smartCleanOpen) {
        setSmartCleanOpen(false);
        closeAndStop();
        return;
      }
      if (assistantOpen) {
        setAssistantOpen(false);
        closeAndStop();
        return;
      }
      if (quickLookPathRef.current) {
        void window.electronAPI?.quickLookClose?.();
        quickLookPathRef.current = null;
        closeAndStop();
        return;
      }
      // The terminal's own key handler collapses an open prediction list first;
      // this capture listener would otherwise close the whole drawer before the
      // input ever sees the Escape. A second Escape (list dismissed) closes it.
      if (terminalOpen && terminalSuggestionsOpen) return;
      if (terminalOpen) {
        void revokeTerminalAdmin();
        setTerminalHelperHoverKey(null);
        setTerminalOpen(false);
        closeAndStop();
        return;
      }
      if (viewOptionsOpen || themesOpen || smartCleanMenuOpen || breadcrumbsMenuOpen || driveMenuKey) {
        setViewOptionsOpen(false);
        setThemesOpen(false);
        setSmartCleanMenuOpen(false);
        setBreadcrumbsMenuOpen(false);
        setDriveMenuKey(null);
        closeAndStop();
        return;
      }
      resetFocus();
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [assistantOpen, breadcrumbsMenuOpen, contextMenu, driveMenuKey, hiddenSpaceAdminPromptOpen, loading, onboardingOpen, revokeTerminalAdmin, smartCleanMenuOpen, smartCleanOpen, terminalAdminPromptOpen, terminalOpen, terminalSuggestionsOpen, themesOpen, viewOptionsOpen]);

  const totalCollectorSize = collector.reduce((s, i) => s + (i.size || 0), 0);
  const totalCloudBasketSize = cloudBasket.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
  const totalCloudBasketLocal = cloudBasket.reduce((sum, item) => sum + (Number(item.localBytes) || 0), 0);
  const cloudBasketDownloaded = cloudBasket.filter(item => (Number(item.localBytes) || 0) > 0).length;
  const selectedTypeFilters = Array.isArray(viewOptions.typeFilter)
    ? viewOptions.typeFilter
    : (viewOptions.typeFilter && viewOptions.typeFilter !== 'all' ? [viewOptions.typeFilter] : []);
  // Any deviation from the default view -- including sort field and direction --
  // turns the trigger yellow, so an active sort/filter is visible at a glance.
  const sortCustomised = viewOptions.sortBy !== DEFAULT_VIEW_OPTIONS.sortBy
    || viewOptions.sortDirection !== DEFAULT_VIEW_OPTIONS.sortDirection;
  const filtersActive = sortCustomised
    || selectedTypeFilters.length > 0
    || viewOptions.sizeFilter !== 'all'
    || viewOptions.dateFilter !== 'all'
    || Boolean(viewOptions.nameQuery.trim())
    || (cloudView && (Boolean(viewOptions.cloudOffline) || Boolean(viewOptions.cloudOnline)));
  const toggleTypeFilter = value => setViewOptions(options => {
    const current = Array.isArray(options.typeFilter)
      ? options.typeFilter
      : (options.typeFilter && options.typeFilter !== 'all' ? [options.typeFilter] : []);
    const next = current.includes(value) ? current.filter(item => item !== value) : [...current, value];
    return { ...options, typeFilter: next };
  });

  // Filter out items already collected from the TOC list. A real file hover
  // has no relevant child list, so keep only its header and size visible.
  const expandedArchivePaths = new Set(Object.keys(packageContentsShown).filter(path => packageContentsShown[path]));
  const hoveredArchiveChildren = liveHoveredNode ? (archiveContentsByPath[liveHoveredNode.path] || liveHoveredNode.children || []) : [];
  const hoveredExpandedArchive = Boolean(
    liveHoveredNode &&
    isArchiveNode(liveHoveredNode) &&
    expandedArchivePaths.has(liveHoveredNode.path) &&
    hoveredArchiveChildren.length
  );
  const currentExpandedArchive = Boolean(
    previewNode &&
    isArchiveNode(previewNode) &&
    expandedArchivePaths.has(previewNode.path) &&
    ((archiveContentsByPath[previewNode.path]?.length || 0) > 0 || (previewNode.children?.length || 0) > 0)
  );
  // A locked hidden-space slice behaves like a leaf: show only its title + size.
  const isLockedHiddenHover = Boolean(
    liveHoveredNode
      && (liveHoveredNode.path === '__hidden__'
        || liveHoveredNode.name === 'hidden space...'
        || liveHoveredNode.isHiddenSpaceRemainder)
      && liveHoveredNode.hiddenSpaceAdminUnlocked !== true
  );
  const isFileHover = (liveHoveredNode?.type === 'file' && !hoveredExpandedArchive && !currentExpandedArchive) || isCollapsedAppHover || isLockedHiddenHover;
  // Let the chart suppress its static locked-hidden outline while that slice is
  // hovered, so the pulse overlay's transparent phase is genuinely transparent.
  const lockedHiddenHoverPath = isLockedHiddenHover ? (liveHoveredNode?.path || null) : null;
  const archiveDisplaySource = hoveredExpandedArchive
    ? liveHoveredNode
    : currentExpandedArchive
      ? currentViewNode
      : null;
  const archiveDisplayChildren = archiveDisplaySource
    ? sortNodes(
      (archiveContentsByPath[archiveDisplaySource.path] || archiveDisplaySource.children || []).filter(item => matchesViewFilters(item, viewOptions, displayMetadata)),
      viewOptions,
      displayMetadata
    )
    : null;
  const visibleChildren = isFileHover
    ? []
    : (archiveDisplayChildren || previewNode?.children || []).filter(item => !collectedPaths.has(item.path));
  const currentArchivePath = currentViewDisplayNode && isArchiveNode(currentViewDisplayNode) ? currentViewDisplayNode.path : null;
  const currentArchiveStatus = currentArchivePath ? packageContentsStatus[currentArchivePath] : null;
  const treeSelectionChildren = (chartNode?.children || []).filter(item => !collectedPaths.has(item.path));
  const visibleChildrenRef = useRef(visibleChildren);
  const treeSelectionChildrenRef = useRef(treeSelectionChildren);
  // Type-ahead: the content list element (for scroll-into-view) and the small
  // buffer of recently typed letters.
  const contentListRef = useRef(null);
  const typeAheadRef = useRef({ buffer: '', at: 0, path: null });
  visibleChildrenRef.current = visibleChildren;
  treeSelectionChildrenRef.current = treeSelectionChildren;
  arrowStateRef.current = {
    currentViewPath: currentViewNode?.path || null,
    visibleChildren,
    treeSelectionChildren,
    treeSelectionPath,
    pointerNode,
    focusedNode: focusedLiveNode,
    hoveredNode: liveHoveredNode,
        highlightedPath,
    keyboardNavigationActive
      };
  useEffect(() => {
    const getStateSnapshot = () => {
      const state = arrowStateRef.current;
      const children = state.treeSelectionChildren || state.visibleChildren || [];
      const renderedChildren = state.visibleChildren || [];
      const activePath = state.treeSelectionPath || state.pointerNode?.path || state.focusedNode?.path || state.highlightedPath || null;
      return {
        currentViewPath: state.currentViewPath,
        pointerPath: state.pointerNode?.path || null,
        focusedPath: state.focusedNode?.path || null,
        hoveredPath: state.hoveredNode?.path || null,
        highlightedPath: state.highlightedPath || null,
        visibleList: {
          count: children.length,
          paths: children.map(item => item.path).filter(Boolean),
          activeIndex: children.findIndex(item => item.path === activePath)
        },
        renderedList: {
          count: renderedChildren.length,
          paths: renderedChildren.map(item => item.path).filter(Boolean)
        },
        treeSelectionPath: state.treeSelectionPath || null
      };
    };

    const onArrowKey = event => {
      if (!ARROW_KEYS.has(event.key)) return;

      const target = event.target;
      const activeElement = document.activeElement;
      const targetInfo = describeArrowElement(target);
      const activeElementInfo = describeArrowElement(activeElement);
      const moduleOwner = targetInfo.closestModule || activeElementInfo.closestModule;
      const isEditableOrNative = Boolean(
        target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || target?.isContentEditable
        || activeElement instanceof HTMLInputElement
        || activeElement instanceof HTMLTextAreaElement
        || activeElement instanceof HTMLSelectElement
        || activeElement?.isContentEditable
      );
      const buttonOutsideTree = target instanceof HTMLButtonElement
        && !target.closest('.legend-row, .sunburst-stage, .content-tree-row');
      const before = getStateSnapshot();
      const arrowId = ++arrowEventSequenceRef.current;
      const children = treeSelectionChildrenRef.current;
      const baseDetails = {
        arrowId,
        key: event.key,
        repeat: Boolean(event.repeat),
        modifiers: {
          alt: Boolean(event.altKey),
          ctrl: Boolean(event.ctrlKey),
          meta: Boolean(event.metaKey),
          shift: Boolean(event.shiftKey)
        },
        target: targetInfo,
        activeElement: activeElementInfo,
        currentViewPath: before.currentViewPath,
        visibleList: before.visibleList,
        renderedList: before.renderedList,
        before: {
          pointerPath: before.pointerPath,
          focusedPath: before.focusedPath,
          hoveredPath: before.hoveredPath,
          highlightedPath: before.highlightedPath,
          treeSelectionPath: before.treeSelectionPath || null
        },
        preventedBefore: Boolean(event.defaultPrevented)
      };

      let ownership = moduleOwner || null;
      let reason = moduleOwner ? 'existing-module-focus' : null;
      let selectedTarget = null;
      let handledByGlobalTree = false;

      if (!ownership && isEditableOrNative) {
        ownership = 'editable/native-control';
        reason = 'native-or-editable-focus';
      } else if (!ownership && (viewState !== 'scan' || loading || nodeLoading)) {
        ownership = 'ignored';
        reason = viewState !== 'scan' ? 'not-in-scan-view' : loading ? 'scan-loading' : 'node-loading';
      } else if (!ownership && buttonOutsideTree) {
        ownership = 'ignored';
        reason = 'button-outside-tree-or-chart';
      } else if (!ownership && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        if (!children.length) {
          ownership = 'ignored';
          reason = 'empty-visible-list';
        } else {
          ownership = 'tree-global';
          const currentPath = (children.some(item => item.path === before.treeSelectionPath) ? before.treeSelectionPath : null)
            || (children.some(item => item.path === before.focusedPath) ? before.focusedPath : null)
            || (children.some(item => item.path === before.highlightedPath) ? before.highlightedPath : null);
          let currentIndex = children.findIndex(item => item.path === currentPath);
          if (currentIndex < 0) currentIndex = event.key === 'ArrowDown' ? -1 : children.length;
          const nextIndex = Math.max(0, Math.min(children.length - 1, currentIndex + (event.key === 'ArrowDown' ? 1 : -1)));
          const nextNode = children[nextIndex];
          if (nextNode) {
            selectedTarget = { path: nextNode.path, index: nextIndex };
            handledByGlobalTree = true;
            keyboardNavigationRef.current = true;
            quickLookKeyboardPriorityRef.current = true;
            quickLookNodeRef.current = nextNode;
            setKeyboardNavigationActive(true);
            event.preventDefault();
            setTreeSelectionPath(nextNode.path);
            setFocusedNode(nextNode);
            setHighlightedPath(nextNode.path);
            if (quickLookPathRef.current) {
              quickLookNodeRef.current = nextNode;
              void handleQuickLook(nextNode, { keyboardNavigation: true });
            }
            const row = document.querySelector(`[data-tree-path="${CSS.escape(nextNode.path)}"]`);
            row?.scrollIntoView({ block: 'nearest' });
            reason = event.repeat ? 'current-global-tree-handler-repeat' : 'current-global-tree-handler';
          } else {
            ownership = 'ignored';
            reason = 'no-selectable-target';
          }
        }
      } else if (!ownership) {
        ownership = 'tree-global';
        reason = 'direction-not-handled-by-current-global-handler';
      }

      const predictedAfter = handledByGlobalTree && selectedTarget
        ? {
          ...before,
          pointerPath: before.pointerPath,
          focusedPath: selectedTarget.path,
          hoveredPath: before.hoveredPath,
          highlightedPath: selectedTarget.path,
          treeSelectionPath: selectedTarget.path,
          visibleList: { ...before.visibleList, activeIndex: selectedTarget.index },
          renderedList: before.renderedList
        }
        : before;
      recordPerfInstant('keyboard.arrow-keydown', {
        ...baseDetails,
        ownership: ownership || 'ignored',
        reason,
        selectedTarget,
        handled: handledByGlobalTree,
        prevented: Boolean(event.defaultPrevented),
        after: {
            pointerPath: predictedAfter.pointerPath,
            focusedPath: predictedAfter.focusedPath,
            hoveredPath: predictedAfter.hoveredPath,
            highlightedPath: predictedAfter.highlightedPath,
            treeSelectionPath: predictedAfter.treeSelectionPath || null
          }

      });

      window.setTimeout(() => {
        const after = getStateSnapshot();
        recordPerfInstant('keyboard.arrow-state-after', {
          arrowId,
          key: event.key,
          ownership: ownership || 'ignored',
          currentViewPath: after.currentViewPath,
          visibleList: after.visibleList,
          renderedList: after.renderedList,
          after: {
            pointerPath: after.pointerPath,
            focusedPath: after.focusedPath,
            hoveredPath: after.hoveredPath,
            highlightedPath: after.highlightedPath,
            treeSelectionPath: after.treeSelectionPath || null
          },
          prevented: Boolean(event.defaultPrevented)
        });
      }, 0);
    };
    window.addEventListener('keydown', onArrowKey);
    return () => window.removeEventListener('keydown', onArrowKey);
  }, [treeSelectionPath, focusedLiveNode, highlightedPath, viewState, loading, nodeLoading, handleQuickLook]);

  // Finder-style type-ahead in the content list: typing the first letters of a
  // name jumps to that row and scrolls it into view. The buffer resets after a
  // short pause, so one letter is a quick jump and a typed word refines it;
  // pressing the same letter again cycles through the names starting with it.
  useEffect(() => {
    if (viewState !== 'scan' || loading || nodeLoading) return undefined;
    const reset = () => { typeAheadRef.current = { buffer: '', at: 0, path: null }; };
    const onTypeAhead = event => {
      if (event.key === 'Escape') { reset(); return; }
      if (event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1) return;
      const target = event.target;
      if (target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || target instanceof HTMLSelectElement
        || target?.isContentEditable) return;
      // A dialog owns the keyboard while it is up; do not jump the list behind it.
      if (target?.closest?.('[aria-modal="true"]')) return;
      if (/\s/.test(event.key)) { reset(); return; }

      const items = (visibleChildrenRef.current || []).filter(item => (
        item?.path && !String(item.path).startsWith('__') && item.type !== 'special'
      ));
      if (!items.length) return;

      const typed = event.key.toLocaleLowerCase();
      const now = Date.now();
      const previous = typeAheadRef.current;
      const continuing = now - previous.at <= 700;
      const names = items.map(item => String(item.name || '').toLocaleLowerCase());

      let buffer = `${continuing ? previous.buffer : ''}${typed}`;
      let index = names.findIndex(name => name.startsWith(buffer));
      let cycling = false;
      if (index < 0 && continuing && buffer.length > 1) {
        // A repeated letter refines nothing: cycle through that letter's names.
        buffer = typed;
        cycling = true;
        index = names.findIndex(name => name.startsWith(buffer));
      }
      if (index < 0) return;
      if (cycling) {
        const currentIndex = items.findIndex(item => item.path === previous.path);
        if (currentIndex >= 0) {
          for (let step = 1; step <= items.length; step += 1) {
            const candidate = (currentIndex + step) % items.length;
            if (names[candidate].startsWith(buffer)) { index = candidate; break; }
          }
        }
      }

      const match = items[index];
      if (!match) return;
      event.preventDefault();
      typeAheadRef.current = { buffer, at: now, path: match.path };
      setKeyboardNavigationActive(true);
      setTreeSelectionPath(match.path);
      setFocusedNode(match);
      setHighlightedPath(match.path);
      const row = contentListRef.current?.querySelector(`[data-tree-path="${CSS.escape(match.path)}"]`);
      row?.scrollIntoView?.({ block: 'nearest' });
    };
    window.addEventListener('keydown', onTypeAhead);
    return () => window.removeEventListener('keydown', onTypeAhead);
  }, [viewState, loading, nodeLoading]);
  const visibleChildCount = visibleChildren.length;
  const visibleSizesKey = visibleChildren.slice(0, 20).map(child => Number(child.size) || 0).join(',');
  useEffect(() => {
    if (!currentArchivePath) return;
    const cachedChildren = archiveContentsByPath[currentArchivePath] || [];
    recordPerfInstant('archive.render-state', {
      path: currentArchivePath,
      shown: Boolean(packageContentsShown[currentArchivePath]),
      cacheChildren: cachedChildren.length,
      cacheSizes: cachedChildren.slice(0, 20).map(child => Number(child.size) || 0),
      currentNodeChildren: currentViewDisplayNode?.children?.length || 0,
      chartChildren: chartNode?.children?.length || 0,
      previewChildren: previewNode?.children?.length || 0,
      visibleChildren: visibleChildCount,
      visibleSizes: visibleSizesKey ? visibleSizesKey.split(',').map(Number) : []
    });
  }, [currentArchivePath, archiveContentsByPath, packageContentsShown, currentViewDisplayNode, chartNode, previewNode, visibleChildCount, visibleSizesKey]);
  // The node size is authoritative; summing children can differ because du
  // reports allocated directory blocks and hidden/excluded entries separately.
  const currentTotalSize = previewNode?.size || 0;
  const liveHeaderNode = isFileHover ? liveHoveredNode : previewNode;
  // In the "available offline" view the hub and header must describe bytes on
  // this Mac too. The raw hovered node still carries the cloud size, so switch it
  // explicitly; when not hovering, `previewNode.size` is already the local total.
  const cloudLocalSizes = cloudView && usesLocalCloudSizes(viewOptions, previewNode);
  const hoveredDisplayNode = liveHoveredNode && cloudLocalSizes
    ? { ...liveHoveredNode, size: Number(liveHoveredNode.localBytes) || 0 }
    : liveHoveredNode;
  const centerBytes = hoveredDisplayNode ? Number(hoveredDisplayNode.size) || 0 : currentTotalSize;
  // Lower-bound treatment for a partially-walked cloud folder's total.
  const headerSizeLabel = nodeSizeLabel(isFileHover ? hoveredDisplayNode : previewNode, formatBytes);
  // "On this Mac": bytes actually stored locally for the same node. Rolls up the
  // same way as the cloud size, and reads as a lower bound for a partial folder.
  const headerLocalBytes = Number(liveHeaderNode?.localBytes) || 0;
  // Provider shown in the cloud-trash UI, and the destination its Trash action
  // actually targets. `cloudProviderName` (from the detected provider folder) and
  // `cloudRecovery` are the single source for every cloud-trash string -- basket,
  // confirm title/body/button, success message, recovery note, empty state, legend
  // and context menu -- so none can drift to a hard-coded provider or destination.
  const cloudProviderSource = currentDrive?.scanPath || scannedTree?.path;
  const cloudProviderName = cloudProviderLabel(cloudProviderSource);
  const cloudRecovery = cloudRecoveryCopy(cloudProviderName);
  const cloudDestination = cloudRecovery.destination;
  const cloudTrashUrl = googleDriveTrashUrl(cloudProviderSource);
  // Drive-root only: leave a proportional gap for free space in the root ring.
  // Disabled for folder scans and any drilled-in / virtual view (path differs).
  const driveRootPath = currentDrive?.scanPath || currentDrive?.mount || null;
  const chartFreeFraction = (currentDrive
    && !currentDrive.isCustomFolder
    && Number(currentDrive.total) > 0
    && chartNode?.path
    && driveRootPath
    && chartNode.path === driveRootPath)
    ? Math.max(0, Math.min(1, (Number(currentDrive.free) || 0) / Number(currentDrive.total)))
    : 0;
  const chartFreeLabel = chartFreeFraction > 0 ? formatBytes(Number(currentDrive?.free) || 0) : '';
  const chartFreeValue = chartFreeLabel ? chartFreeLabel.split(' ')[0] : '';
  const chartFreeUnit = chartFreeLabel ? chartFreeLabel.split(' ')[1] : '';

  return (
    <div className={`mac-window ${monoTheme ? `theme-${theme}` : ''}`} onClick={() => { setContextMenu(null); }}>
      {assistantOpen && (
        <div className="assistant-backdrop">
          <section
            className="assistant-drawer"
            role="dialog"
            aria-modal="true"
            aria-labelledby="assistant-title"
            onClick={event => event.stopPropagation()}
          >
            <div className="assistant-header">
              <div>
                <div className="assistant-kicker">ASK SIRI / SHORTCUT</div>
                <h2 id="assistant-title">Object information</h2>
                {assistantItem?.name && <div className="assistant-subject" title={assistantItem.path}>{assistantItem.name}</div>}
              </div>
              <button className="assistant-close" aria-label="Close Ask Siri result" title="Close" onClick={() => setAssistantOpen(false)}>
                <X size={15} />
              </button>
            </div>
            {assistantLoading ? (
              <div className="assistant-loading" role="status" aria-live="polite">
                <span>Researching with Shortcuts…</span>
                <span className="assistant-loading-subtitle">The result will return here when the background shortcut finishes.</span>
              </div>
            ) : assistantResult?.ok ? (
              <>
                <div className="assistant-result-toolbar">
                  <div className="assistant-result-meta">
                    {assistantTransformMode ? `Formatting ${assistantTransformMode}…` : `Returned by ${assistantResult.shortcutName || 'Sunburst Disk — Ask Siri'}`}
                  </div>
                  <div className="assistant-result-actions">
                    <button className="assistant-format-btn" type="button" disabled={Boolean(assistantTransformMode)} onClick={() => void transformAssistantResult('expand')} title="Expand" aria-label="Expand">
                      <Maximize2 size={13} />
                    </button>
                    <button className="assistant-format-btn" type="button" disabled={Boolean(assistantTransformMode)} onClick={() => void transformAssistantResult('shorten')} title="Shorten" aria-label="Shorten">
                      <Minimize2 size={13} />
                    </button>
                    <button className="assistant-format-btn" type="button" disabled={Boolean(assistantTransformMode)} onClick={() => void transformAssistantResult('simplify')} title="Simplify" aria-label="Simplify">
                      <Sparkles size={13} />
                    </button>
                    <button className="assistant-format-btn" type="button" disabled={Boolean(assistantTransformMode)} onClick={() => void transformAssistantResult('bullets')} title="Bullet List" aria-label="Bullet List">
                      <List size={13} />
                    </button>
                    <button className="assistant-copy-btn" type="button" disabled={Boolean(assistantTransformMode)} onClick={() => void copyAssistantResult()} title="Copy" aria-label="Copy" data-copied={assistantCopied ? 'true' : 'false'}>
                      <Copy size={13} />
                    </button>
                  </div>
                </div>
                {assistantTransformError && <div className="assistant-transform-error" role="alert">{assistantTransformError}</div>}
                <div className="assistant-output">{assistantResult.output}</div>
                <div className="assistant-note">Informational result only. Sunburst Disk does not delete, move or modify anything from this panel.</div>
              </>
            ) : (
              <div className="assistant-error" role="alert">
                <strong>Ask Siri could not return a result.</strong>
                <span>{assistantResult?.error || 'The Shortcut returned no usable output.'}</span>
                {assistantResult?.setupRequired && <span>Create or enable the named Shortcut, then try again.</span>}
                {assistantResult?.diagnostics && (
                  <details className="assistant-diagnostics">
                    <summary>Technical diagnostics</summary>
                    <code>{JSON.stringify(assistantResult.diagnostics, null, 2)}</code>
                  </details>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ── Header ──────────────────────────────────────────────────────────── */}
      <header className="mac-header" data-tauri-drag-region="deep">
        {viewState === 'scan' ? (
          <div className="mac-toolbar">
            <div className="nav-history-controls" aria-label="Navigation history">
              <button
                className="nav-icon-btn"
                title="Back"
                aria-label="Back"
                disabled={historyBack.length === 0}
                onClick={() => navigateHistory('back')}
              >
                <ChevronLeft size={13} />
              </button>
              <button
                className="nav-icon-btn"
                title="Forward"
                aria-label="Forward"
                disabled={historyForward.length === 0}
                onClick={() => navigateHistory('forward')}
              >
                <ChevronRight size={13} />
              </button>
            </div>
            <div className={`breadcrumb-shell ${breadcrumbsCompact ? 'compact' : ''}`} ref={breadcrumbRef}>
              <div className="mac-breadcrumbs">
                <span className="mac-pill" data-tauri-drag-region="false" title="Disks and Folders" onClick={() => setViewState('drives')}>
                  {compactBreadcrumbLabel('Disks and Folders')}
                </span>
                {breadcrumbsCompact ? (
                  <>
                    <ChevronRight size={10} color="#656c7a" />
                    <div className="breadcrumb-overflow">
                      <button
                        className="mac-pill breadcrumb-ellipsis"
                        title="Show intermediate levels"
                        aria-label="Show intermediate breadcrumb levels"
                        aria-expanded={breadcrumbsMenuOpen}
                        onClick={event => {
                          event.stopPropagation();
                          setBreadcrumbsMenuOpen(open => !open);
                        }}
                      >…</button>
                      {breadcrumbsMenuOpen && (
                        <div className="breadcrumb-overflow-menu" data-tauri-drag-region="false" onClick={event => event.stopPropagation()}>
                          {navStack.slice(1, -2).map((node, offset) => {
                            const idx = offset + 1;
                            return (
                              <button key={node.path || idx} className="breadcrumb-menu-item" title={node.name} onClick={() => {
                                setBreadcrumbsMenuOpen(false);
                                navigateTo(node, idx);
                              }}>
                                {compactBreadcrumbLabel(node.name)}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    {navStack.slice(-2).map((node, offset) => {
                      const idx = navStack.length - 2 + offset;
                      return (
                        <React.Fragment key={node.path || idx}>
                          <ChevronRight size={10} color="#656c7a" />
                          <span className={`mac-pill ${idx === navStack.length - 1 ? 'active' : ''}`} data-tauri-drag-region="false" title={node.name} onClick={() => navigateTo(node, idx)}>
                            {compactBreadcrumbLabel(node.name)}
                          </span>
                        </React.Fragment>
                      );
                    })}
                  </>
                ) : navStack.map((node, idx) => (
                  <React.Fragment key={node.path || idx}>
                    <ChevronRight size={10} color="#656c7a" />
                    <span className={`mac-pill ${idx === navStack.length - 1 ? 'active' : ''}`} data-tauri-drag-region="false" title={node.name} onClick={() => navigateTo(node, idx)}>
                      {compactBreadcrumbLabel(node.name)}
                    </span>
                  </React.Fragment>
                ))}
              </div>
              <div className="breadcrumbs-measure" ref={breadcrumbMeasureRef} aria-hidden="true">
                <span className="mac-pill">Disks and Folders</span>
                {navStack.map((node, idx) => (
                  <React.Fragment key={node.path || idx}>
                    <ChevronRight size={10} />
                    <span className="mac-pill">{compactBreadcrumbLabel(node.name)}</span>
                  </React.Fragment>
                ))}
              </div>
            </div>
            <button
              className={`nav-icon-btn refresh-btn ${refreshing ? 'is-refreshing' : ''}`}
              title="Refresh current folder"
              aria-label="Refresh current folder"
              disabled={refreshing || loading || !currentViewNode}
              onClick={() => { void refreshCurrentFolder(); }}
            >
              <RefreshCw size={13} />
            </button>
            {!cloudView && (
            <div className="smart-clean-menu-wrap">
              <button
                className={`smart-clean-toolbar-btn ${smartCleanMenuOpen ? 'active' : ''}`}
                title="Review Smart Clean candidates"
                aria-label="Review Smart Clean candidates"
                aria-expanded={smartCleanMenuOpen}
                onClick={event => {
                  event.stopPropagation();
                  setViewOptionsOpen(false);
                  setThemesOpen(false);
                  setSmartCleanMenuOpen(open => !open);
                }}
              >
                Smart Clean <ChevronDown size={10} />
              </button>
              {smartCleanMenuOpen && (
                <div className="smart-clean-menu" onClick={event => event.stopPropagation()}>
                  {!currentDrive?.isCustomFolder && (
                    <button className="smart-clean-menu-item" onClick={() => { void openSmartClean('storage'); }}>
                      <span>Current Storage</span><span className="smart-clean-menu-hint">approved user-level locations</span>
                    </button>
                  )}
                  <button
                    className="smart-clean-menu-item"
                    disabled={!currentViewNode || currentViewNode.type !== 'directory' || currentViewNode.path?.startsWith('__')}
                    onClick={() => { void openSmartClean('folder'); }}
                  >
                    <span>Current Folder</span><span className="smart-clean-menu-hint">{currentViewNode?.type === 'directory' ? compactBreadcrumbLabel(currentViewNode.name) : 'analyzed folder required'}</span>
                  </button>
                </div>
              )}
            </div>
            )}
            <div className="themes-menu-wrap">
              <button
                className={`themes-toggle ${themesOpen ? 'active' : ''}`}
                title="Choose theme"
                aria-label="Choose theme"
                aria-expanded={themesOpen}
                onClick={event => {
                  event.stopPropagation();
                  setViewOptionsOpen(false);
                  setSmartCleanMenuOpen(false);
                  setThemesOpen(open => !open);
                }}
              >
                Themes <ChevronDown size={11} />
              </button>
              {themesOpen && (
                <div className="themes-menu" onClick={event => event.stopPropagation()}>
                  {THEMES.map(option => (
                    <button
                      key={option.id}
                      className={`theme-menu-item ${theme === option.id ? 'selected' : ''}`}
                      title={option.hint}
                      onClick={() => { setTheme(option.id); setThemesOpen(false); }}
                    >
                      <span className="theme-menu-name">
                        <span className="theme-swatch" style={{ background: option.swatch }} aria-hidden="true" />
                        {option.label}
                      </span>
                      {theme === option.id && <span className="theme-check">✓</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              className={`details-toggle ${detailsOpen ? 'active' : ''}`}
              title={detailsOpen ? 'Hide Details' : 'Show Details'}
              aria-label={detailsOpen ? 'Hide Details sidebar' : 'Show Details sidebar'}
              aria-pressed={detailsOpen}
              onClick={() => setDetailsOpen(open => !open)}
            >
              {detailsOpen ? <PanelRightClose size={13} /> : <PanelRight size={13} />}
              <span>Details</span>
            </button>
          </div>
        ) : (
          <>
            <div className="mac-title">Sunburst Disk</div>
            <button
              type="button"
              className="home-info-btn"
              title="Open Welcome"
              aria-label="Open Welcome"
              onClick={() => {
                setAskSiriSetupStatus(null);
                setOnboardingOpen(true);
              }}
            >
              i
            </button>
          </>
        )}
      </header>

      {updateActivity && (
        <div className={`update-toast ${updateActivity.phase || ''}`} role="status" aria-live="polite">
          <strong>
            {updateActivity.phase === 'downloading'
              ? `Downloading Sunburst Disk ${updateActivity.version || ''}…`
              : updateActivity.phase === 'mounting'
                ? 'Opening the installer…'
                : updateActivity.phase === 'done'
                  ? 'Update downloaded'
                  : 'Update download failed'}
          </strong>
          <span>
            {updateActivity.phase === 'downloading'
              ? `${formatBytes(updateActivity.received || 0)}${updateActivity.total ? ` of ${formatBytes(updateActivity.total)}` : ''}`
              : updateActivity.phase === 'mounting'
                ? 'The disk image will open in Finder.'
                : updateActivity.phase === 'done'
                  ? 'Drag Sunburst Disk into Applications, then quit and reopen it.'
                  : (updateActivity.error || 'Please try again from the app menu.')}
          </span>
          {updateActivity.phase === 'downloading' && (
            <div className="update-toast-bar">
              <div
                className="update-toast-fill"
                style={{
                  width: `${updateActivity.total
                    ? Math.min(100, Math.round(((updateActivity.received || 0) / updateActivity.total) * 100))
                    : 100}%`
                }}
              />
            </div>
          )}
        </div>
      )}

      {onboardingOpen && (
        <div className="onboarding-backdrop" role="presentation" onClick={completeOnboarding}>
          <section className="onboarding-modal" role="dialog" aria-modal="true" aria-labelledby="onboarding-title" onClick={event => event.stopPropagation()}>
            <button
              type="button"
              className="onboarding-close"
              title="Close Welcome"
              aria-label="Close Welcome"
              onClick={completeOnboarding}
            >
              <X size={14} strokeWidth={2} aria-hidden="true" />
            </button>
            <div className="onboarding-kicker">SUNBURST DISK · {onboardingIsUpdate ? `UPDATED ${APP_VERSION}` : 'WELCOME'}</div>
            <h1 id="onboarding-title">{onboardingIsUpdate ? `What’s new in Sunburst Disk ${APP_VERSION}` : 'Understand your storage at a glance'}</h1>
            <p className="onboarding-intro">Sunburst Disk lets you understand storage before you act: scan a disk or one folder, move through the same hierarchy in the sunburst and content tree, inspect real file details, follow live Finder changes and send reviewed candidates to Collector. Nothing is removed automatically.</p>

            <div className="onboarding-columns">
              <div className="onboarding-section">
                <div className="onboarding-section-title">{onboardingIsUpdate ? 'Recent improvements' : 'Core features'}</div>
                <ul className="onboarding-list">
                  {(onboardingIsUpdate
                    ? (RELEASE_HIGHLIGHTS[APP_VERSION] || ['Maintenance release: bug fixes and internal improvements.'])
                    : CORE_FEATURES).map(item => <li key={item}>{item}</li>)}
                </ul>
              </div>
              <div className="onboarding-section">
                <div className="onboarding-section-title">Before first scan</div>
                <div className="onboarding-permission">
                  <div>
                    <strong>Notifications <em className="onboarding-permission-status optional">Optional</em></strong>
                    <span>Allows a native notification and sound when a long disk scan finishes.</span>
                  </div>
                  <button type="button" className="onboarding-settings-btn" onClick={() => { void window.electronAPI?.openSystemSettings?.('notifications'); }}>Open Settings</button>
                </div>
                <div className="onboarding-permission">
                  <div>
                    <strong>Ask Siri Shortcut <em className="onboarding-permission-status optional">Optional</em></strong>
                    <span>One-time setup in Apple Shortcuts enables in-app object explanations. The shortcut receives text and returns plain text.</span>
                  </div>
                  <div className="onboarding-permission-actions">
                    <button type="button" className="onboarding-settings-btn" onClick={() => { void handleSetupAskSiri(); }}>Set up</button>
                    {askSiriSetupStatus && <span className="onboarding-setup-status" role="status">{askSiriSetupStatus}</span>}
                  </div>
                </div>
                <div className="onboarding-guide-downloads" aria-label="Save Ask Siri Shortcut guide">
                  <span>Need the full setup recipe?</span>
                  <button type="button" className="onboarding-settings-btn" onClick={() => { void handleSaveShortcutGuide(); }}>Save TXT guide</button>
                  {askSiriSetupStatus && <span className="onboarding-setup-status" role="status">{askSiriSetupStatus}</span>}
                </div>
                <div className="onboarding-note">The TXT guide contains the complete setup recipe and troubleshooting marker. Setup guidance never unlocks deletion.</div>
              </div>
            </div>
            <div className="onboarding-footer">
              <span>This guide appears once on first launch and once after an app update.</span>
              <button type="button" className="onboarding-continue" onClick={completeOnboarding}>Continue to Sunburst Disk</button>
            </div>
          </section>
        </div>
      )}

      {/* ── Screen 1: Drives ────────────────────────────────────────────────── */}
      {viewState === 'drives' && (
        <div className="drives-screen">
          {drivesLoading && drives.length === 0 ? (
            <div className="drives-loading" role="status" aria-live="polite">
              <span className="drives-spinner" aria-hidden="true" />
              <span className="drives-loading-text">Checking connected disks…</span>
            </div>
          ) : (
          <div className="drives-list">
            {drives.map((drive, idx) => {
              const driveKey = getDriveKey(drive);
              const cachedTree = scanCache[driveKey]?.tree;
              const hasCachedScan = Boolean(cachedTree);
              const scannedFolderSize = Number(cachedTree?.size || drive.used || 0);
              return (
              <div key={driveKey || idx} className={`drive-row ${drive.isCustomFolder ? 'custom-folder-row' : ''}`}>
                <div className="drive-icon-meta">
                  {drive.isCustomFolder ? (
                    <Folder className="drive-folder-icon" size={34} strokeWidth={1.35} aria-hidden="true" />
                  ) : (
                    <svg className="drive-icon" viewBox="0 0 40 40">
                      <rect x="4" y="6" width="32" height="28" rx="4" fill={drive.isStartup ? '#b5b5b5' : '#e5a100'} />
                      <circle cx="20" cy="20" r="4" fill="#333" />
                    </svg>
                  )}
                  <div>
                    <div className="drive-name">{drive.name}</div>
                    <div className="drive-desc">{drive.isCustomFolder ? `${formatBytes(scannedFolderSize)} scanned folder` : `${formatBytes(drive.total)} ${drive.isStartup ? 'startup disk' : 'external disk'}`}</div>
                  </div>
                </div>
                <div className="drive-bar-section">
                  <div className="drive-progress-bg">
                    <div className="drive-progress-fill" style={{
                      width: drive.isCustomFolder ? '100%' : drive.usePercent,
                      background: drive.isCustomFolder ? 'linear-gradient(90deg,#60a5fa,#93c5fd)' : drive.isStartup ? 'linear-gradient(90deg,#ff7e5f,#feb47b)' : '#2bd980'
                    }} />
                  </div>
                  <div className="drive-free-text">{drive.isCustomFolder ? formatBytes(scannedFolderSize) : formatBytes(drive.free)}</div>
                </div>
                <div className="drive-scan-control">
                  <button
                    className="mac-action-btn drive-primary-action"
                    onClick={() => hasCachedScan ? handleViewDrive(drive) : handleScanDrive(drive)}
                  >
                    {hasCachedScan ? 'View' : 'Scan'}
                  </button>
                  <button
                    className="mac-action-btn drive-menu-trigger"
                    aria-label={`${hasCachedScan ? 'View' : 'Scan'} options for ${drive.name}`}
                    aria-expanded={driveMenuKey === driveKey}
                    onClick={event => {
                      event.stopPropagation();
                      setDriveMenuKey(current => current === driveKey ? null : driveKey);
                    }}
                  >
                    <ChevronDown size={12} />
                  </button>
                  {driveMenuKey === driveKey && (hasCachedScan || drive.isEjectable || drive.isCustomFolder) && (
                    <div className="drive-menu" onClick={event => event.stopPropagation()}>
                      {hasCachedScan && (
                        <button className="drive-menu-item" onClick={() => handleViewDrive(drive)}>
                          View saved scan
                        </button>
                      )}
                      {hasCachedScan && (
                        <button className="drive-menu-item" onClick={() => handleScanDrive(drive)}>
                          Scan again
                        </button>
                      )}
                      {drive.isEjectable && (
                        <button
                          className="drive-menu-item drive-eject-item"
                          onClick={() => { void handleEjectDrive(drive); }}
                          disabled={ejectingDriveKey === driveKey}
                        >
                          {ejectingDriveKey === driveKey ? 'Ejecting…' : `Eject “${drive.name}”`}
                        </button>
                      )}
                      {drive.isCustomFolder && (
                        <button className="drive-menu-item drive-close-item" onClick={() => closeSavedFolder(drive)}>
                          Close
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
              );
            })}
          </div>
          )}
          <div className="drives-bottom-bar">
            <div className="drives-bottom-actions">
              <button className="mac-action-btn" onClick={() => { void handleScanFolder(); }}>Scan Folder...</button>
              <button className="mac-action-btn cloud-launch" onClick={openCloudStorage}>Cloud Storage</button>
            </div>
          </div>
        </div>
      )}

      {cloudOpen && (
        <div className="cloud-backdrop" onClick={() => setCloudOpen(false)}>
          <section className="cloud-drawer" role="dialog" aria-modal="true" aria-labelledby="cloud-title" onClick={event => event.stopPropagation()}>
            <div className="cloud-header">
              <div>
                <div id="cloud-title" className="cloud-title">Cloud Storage</div>
                <div className="cloud-subtitle">read-only · nothing is deleted or downloaded</div>
              </div>
              <button className="cloud-close" title="Close Cloud Storage" aria-label="Close Cloud Storage" onClick={() => setCloudOpen(false)}>×</button>
            </div>

            {cloudError ? (
              <div className="cloud-status cloud-error">{cloudError}</div>
            ) : (
              <div className="cloud-body">
                <div className="cloud-section">
                  <div className="cloud-section-title">Local state kept by the cloud clients</div>
                  {cloudClientState === null ? (
                    <div className="cloud-status">Measuring…</div>
                  ) : cloudClientState.length === 0 ? (
                    <div className="cloud-status">No cloud clients found on this Mac.</div>
                  ) : (
                    <div className="cloud-list">
                      {cloudClientState.map(entry => (
                        <div className="cloud-row" key={entry.id}>
                          <div className="cloud-row-main">
                            <span className="cloud-row-name">{entry.name}</span>
                            <span className="cloud-row-path" title={entry.path}>{entry.path}</span>
                          </div>
                          <span className="cloud-row-size">{formatBytes(entry.localBytes)}</span>
                          <button type="button" className="cloud-reveal" onClick={() => { void window.electronAPI?.revealInFinder?.(entry.path); }}>Reveal</button>
                        </div>
                      ))}
                    </div>
                  )}
                  <div className="cloud-hint">This is real disk space, but it is client state (indexes and caches) rather than your content — this panel never deletes it.</div>
                </div>

                <div className="cloud-section">
                  <div className="cloud-section-title">Cloud providers</div>
                  {cloudSurvey === null ? (
                    <div className="cloud-status">Scanning cloud providers… streaming providers can take a few seconds.</div>
                  ) : (cloudSurvey.providers || []).length === 0 ? (
                    <div className="cloud-status">No cloud providers are connected on this Mac.</div>
                  ) : (
                    (cloudSurvey.providers || []).map(provider => (
                      <div className="cloud-provider" key={provider.id}>
                        <div className="cloud-provider-head">
                          <span className="cloud-provider-name">{provider.name}</span>
                          <span className="cloud-provider-actions">
                            <button type="button" className="cloud-scan-btn" onClick={() => openCloudScan(provider)}>Scan</button>
                            <button type="button" className="cloud-reveal" onClick={() => { void window.electronAPI?.revealInFinder?.(provider.path); }}>Reveal in Finder</button>
                          </span>
                        </div>
                        <div className="cloud-provider-figures">
                          <div>
                            <strong>{provider.truncated ? '≥ ' : ''}{formatBytes(provider.cloudBytes)}</strong>
                            <span>in the cloud{provider.truncated ? ' (partial)' : ''}</span>
                          </div>
                          <div><strong>{formatBytes(provider.localBytes)}</strong><span>on this Mac</span></div>
                          <div><strong>{provider.dataless}</strong><span>not downloaded</span></div>
                        </div>
                        {(provider.largest || []).length > 0 && (
                          <div className="cloud-largest">
                            <span className="cloud-largest-title">Largest items stored locally</span>
                            {(provider.largest || []).map(item => (
                              <div className="cloud-largest-row" key={item.path}>
                                <span className="cloud-largest-name" title={item.path}>{item.name}</span>
                                <span className="cloud-row-size">{formatBytes(item.localBytes)}</span>
                                <button type="button" className="cloud-reveal" onClick={() => { void window.electronAPI?.revealInFinder?.(item.path); }}>Reveal</button>
                              </div>
                            ))}
                          </div>
                        )}
                        {!provider.readable && <div className="cloud-hint cloud-warning">Not readable — grant Full Disk Access in System Settings.</div>}
                      </div>
                    ))
                  )}
                </div>

                <div className="cloud-hint">
                  This panel lists system cloud mirrors (macOS File Provider) only. A sync folder in a custom location — for example Dropbox on an external drive — is not one; scan it as a regular folder instead.
                </div>

                {cloudSurvey?.sharesHomeFolders && (
                  <div className="cloud-hint cloud-warning">iCloud is also syncing your Desktop and Documents, so those files appear both here and in the home scan — do not add the two together.</div>
                )}
                <div className="cloud-notes">
                  {(cloudSurvey?.notes || []).map(note => <div key={note}>{note}</div>)}
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {smartCleanOpen && (
        <div className="smart-clean-backdrop">
          <section className="smart-clean-drawer" role="dialog" aria-modal="true" aria-labelledby="smart-clean-title" onClick={event => event.stopPropagation()}>
            <div className="smart-clean-header">
              <div>
                <div id="smart-clean-title" className="smart-clean-title">Smart Clean</div>
                <div className="smart-clean-subtitle">{smartCleanScope === 'folder' ? 'Current Folder' : 'Current Storage'} · review only — nothing is removed automatically</div>
              </div>
              <button className="smart-clean-close" title="Close Smart Clean" onClick={() => setSmartCleanOpen(false)}>×</button>
            </div>
            {smartCleanLoading ? (
              <div className="smart-clean-status">Inspecting approved user cache, log and candidate locations…</div>
            ) : smartCleanData?.error ? (
              <div className="smart-clean-status smart-clean-error">{smartCleanData.error}</div>
            ) : (
              <>
                <div className="smart-clean-scope-path" title={smartCleanData?.scopePath}>{smartCleanData?.scopePath || 'Current scope'}</div>
                <div className="smart-clean-summary">
                  <div><strong>{smartCleanCandidates.length}</strong><span>candidates</span></div>
                  <div><strong>{formatBytes(smartCleanSelectedSize)}</strong><span>selected</span></div>
                  <div className="smart-clean-summary-actions">
                    <button onClick={() =>     setSmartCleanSelected(new Set(smartCleanVisibleCandidates.map(candidate => candidate.path)))
} disabled={!smartCleanVisibleCandidates.length}>Select visible</button>
                    <button onClick={() => setSmartCleanSelected(new Set())} disabled={!smartCleanSelected.size}>Clear</button>
                  </div>
                </div>
                <div className="smart-clean-risk-tabs" role="tablist" aria-label="Smart Clean deletion safety">
                  {[
                    ['safe', 'Safe', smartCleanRiskCounts.safe],
                    ['review', 'Moderate', smartCleanRiskCounts.review],
                    ['high', 'High risk', smartCleanRiskCounts.high],
                    ['all', 'Everything', smartCleanCandidates.length]
                  ].map(([key, label, count]) => (
                    <button key={key} className={smartCleanRiskFilter === key ? 'active' : ''} role="tab" aria-selected={smartCleanRiskFilter === key} onClick={() => {
                      recordPerfInstant('smart-clean.filter-change', { filterKind: 'risk', ...buildSmartCleanTelemetry(smartCleanCandidates, key, smartCleanCategoryFilters) });
                      setSmartCleanRiskFilter(key);
                    }}>{label} <span>{count}</span></button>
                  ))}
                </div>
                <div className="smart-clean-safety-note">Safe = regenerable caches, logs and developer data. Moderate = saved state, incomplete downloads, old installers, Trash and screenshot-like personal files. High risk = duplicate fingerprints requiring manual verification. Mail attachments, Messages, Photos, Containers, Group Containers and Application Support remain excluded.</div>
                <div className="smart-clean-root-summary" aria-label="Filter Smart Clean locations">
                  <button type="button" className={smartCleanCategoryFilters.size === 0 ? 'active' : ''} onClick={() => {
                    recordPerfInstant('smart-clean.filter-change', { filterKind: 'category-reset', ...buildSmartCleanTelemetry(smartCleanCandidates, smartCleanRiskFilter, new Set()) });
                    setSmartCleanCategoryFilters(new Set());
                  }}>All locations</button>
                  {(smartCleanData?.roots || []).map(root => (
                    <button
                      type="button"
                      key={root.id}
                      className={smartCleanCategoryFilters.has(root.id) ? 'active' : ''}
                      aria-pressed={smartCleanCategoryFilters.has(root.id)}
                      title={root.path || root.label}
                      onClick={() => setSmartCleanCategoryFilters(previous => {
                        const next = new Set(previous);
                        if (next.has(root.id)) next.delete(root.id);
                        else next.add(root.id);
                        recordPerfInstant('smart-clean.filter-change', { filterKind: 'category', changedCategoryId: root.id, changedCategoryLabel: root.label, ...buildSmartCleanTelemetry(smartCleanCandidates, smartCleanRiskFilter, next) });
                        return next;
                      })}
                    >{root.label}: {root.unavailable ? 'unavailable' : root.candidates}</button>
                  ))}
                </div>
                <div className="smart-clean-list">
                  {smartCleanVisibleCandidates.map(candidate => {
                    const risk = normalizeSmartCleanRiskValue(candidate.risk);
                    const ageDays = smartCleanAgeDays(candidate);
                    const ageLabel = formatSmartCleanAge(ageDays);
                    return (
                      <label key={candidate.path} className="smart-clean-row">
                        <input
                          type="checkbox"
                          checked={smartCleanSelected.has(candidate.path)}
                          onChange={() => toggleSmartCleanCandidate(candidate.path)}
                        />
                        <span className="smart-clean-candidate-main">
                          <span className="smart-clean-candidate-name">
                            <span className="smart-clean-candidate-label" title={candidate.name}>{candidate.name}</span>
                            {ageLabel && <span className="smart-clean-age">{ageLabel}</span>}
                          </span>
                          <span className="smart-clean-candidate-meta">{candidate.category} · {candidate.reason}</span>
                          <span className="smart-clean-candidate-path" title={candidate.path}>{candidate.path}</span>
                          {candidate.verification && <span className="smart-clean-candidate-verification">Verification: {candidate.verification}</span>}
                          {risk === 'safe' && ageDays >= 60 && (
                            <span className="smart-clean-candidate-hint">Unused for {ageDays} days — consider cleaning</span>
                          )}
                        </span>
                        <span className={`smart-clean-risk risk-${risk}`}>{risk === 'safe' ? 'Safe' : risk === 'high' ? 'High' : 'Moderate'}</span>
                        <span className="smart-clean-candidate-size">{formatBytes(candidate.size)}</span>
                      </label>
                    );
                  })}
                  {!smartCleanVisibleCandidates.length && <div className="smart-clean-empty">No candidates in this safety tier. Inspected {smartCleanData?.roots?.length || 0} approved location{smartCleanData?.roots?.length === 1 ? '' : 's'}; a root with no matching items is not a deletion error.</div>}
                </div>
                <div className="smart-clean-footer">
                  <span>{smartCleanData?.excludedCount ? `${smartCleanData.excludedCount} excluded by safety policy` : ''}{smartCleanData?.generatedAt ? ` · Updated ${new Date(smartCleanData.generatedAt).toLocaleTimeString()}` : ''}</span>
                  <button className="smart-clean-export" onClick={() => { void exportSmartCleanSelection(); }} disabled={!smartCleanSelected.size}>Add selected to Collector</button>
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {/* ── Screen 2: Scan View ─────────────────────────────────────────────── */}
      {viewState === 'scan' && (
        <div className="scan-screen" ref={scanAreaRef}>
          {showPermissionHint && (
            <div className="permission-hint" role="status">
              <span>
                macOS asks before Sunburst Disk can read a protected folder such as
                <strong> Downloads</strong>, <strong>Desktop</strong> or <strong>Documents</strong>.
                Granting <strong>Full Disk Access</strong> once stops those prompts and makes the scan complete.
              </span>
              <button
                type="button"
                onClick={() => { void window.electronAPI?.openSystemSettings?.('full-disk-access'); }}
              >Open Settings</button>
              <button
                type="button"
                className="permission-hint-dismiss"
                aria-label="Dismiss permission hint"
                onClick={() => setPermissionHintDismissed(true)}
              >×</button>
            </div>
          )}
          {scanNotice && !cloudView && (
            <div className="scan-complete-toast" role="status" aria-live="polite">
              <strong>{scanNotice.title || 'Disk scan complete'}</strong>
              <span>{scanNotice.body}</span>
            </div>
          )}

          {/* Move & Symlink is reversible for the batch that just ran. */}
          {moveSymlinkBusy && (
            <div className="move-symlink-toast" role="status" aria-live="polite">
              <strong>Moving “{moveSymlinkBusy.name}”…</strong>
              <span>Leaving a symlink at the original path.</span>
            </div>
          )}
          {moveSymlinkUndo && (
            <div className="move-symlink-toast" role="status" aria-live="polite">
              <strong>Moved “{moveSymlinkUndo.name}”</strong>
              <span>Symlink left at the original path.</span>
              <button
                type="button"
                className="move-symlink-undo"
                onClick={() => { void handleUndoMoveAndSymlink(); }}
              >Undo</button>
              <button
                type="button"
                className="move-symlink-dismiss"
                aria-label="Dismiss move confirmation"
                onClick={() => setMoveSymlinkUndo(null)}
              >×</button>
            </div>
          )}

          {cloudView && !cloudBannerDismissed && (
            <div className="cloud-view-banner" role="status">
              <div className="cloud-view-banner-head">
                <strong>Cloud content · read-only</strong>
                <button
                  className="cloud-view-banner-close"
                  type="button"
                  title="Dismiss"
                  aria-label="Dismiss cloud content notice"
                  onClick={() => setCloudBannerDismissed(true)}
                >
                  <X size={13} />
                </button>
              </div>
              <span>
                Sizes are the size each item takes in the cloud — what {currentDrive?.name || 'the provider'} reports — not the space it uses on this Mac. Items you have not downloaded still count at full size here, and nothing is read or downloaded. This view can never collect or delete anything.
                {scannedTree?.truncated ? ' This snapshot stopped at its scan limit, so the sizes are lower bounds — open a folder to load more of it.' : ''}
              </span>
            </div>
          )}

          {/* Chart Area */}
          <div className="chart-area" style={{ flex: `${paneLayout.chartShare} 1 0` }}>
            {cloudView && currentViewNode?.type === 'directory' && currentViewNode?.truncated && !loading && !nodeLoading && (
              <button
                type="button"
                className="cloud-exact-btn chart-exact-btn"
                title="Walk this folder completely to get an exact size (like Finder’s Get Info). May take a while on a large cloud folder."
                onClick={() => { void calculateExactSize(currentViewNode); }}
              >
                Calculate exact size
              </button>
            )}
            {loading ? (
              <div className="scan-loading-status" role="status" aria-live="polite">
                <div className="scan-loading-header">
                  <div className="scan-loading-text">{cloudView ? 'Scanning cloud provider…' : 'Scanning disk…'}</div>
                  <button className="scan-cancel-btn" type="button" title="Cancel scan and return Home" aria-label="Cancel scan and return Home" onClick={() => { void cancelActiveScan(); }}>
                    <X size={15} />
                  </button>
                </div>
                <div className="scan-progress-bar-bg">
                  <div
                    className={`scan-progress-bar-fill ${cloudView || scanProgress.percent < 0 ? 'cloud-indeterminate' : ''}`}
                    style={cloudView || scanProgress.percent < 0 ? undefined : { width: `${Math.max(4, scanProgress.percent)}%` }}
                  />
                </div>
                <div className="scan-progress-status">
                  <span className="scan-current-file">
                    {scanProgress.currentDir || (cloudView ? 'Listing folders…' : 'Indexing folders…')}
                  </span>
                  <span className="scan-percent-text">
                    {cloudView || scanProgress.percent < 0
                      ? `${scanProgress.itemsScanned || 0} items`
                      : `${Math.round(scanProgress.percent)}%`}
                  </span>
                </div>
              </div>
            ) : nodeLoading ? (
              <div className="scan-loading-status" role="status" aria-live="polite">
                <div className="scan-loading-header">
                  <div className="scan-loading-text">{cloudView ? 'Calculating folder size…' : 'Loading folder…'}</div>
                  {cloudView && (
                    <button className="scan-cancel-btn" type="button" title="Stop and keep what has been measured" aria-label="Stop calculating folder size" onClick={() => { void cancelNodeScan(); }}>
                      <X size={15} />
                    </button>
                  )}
                </div>
                {cloudView && (
                  <div className="scan-progress-bar-bg">
                    <div className="scan-progress-bar-fill cloud-indeterminate" />
                  </div>
                )}
                {cloudView && (
                  <div className="scan-progress-status">
                    <span className="scan-current-file">{scanProgress.currentDir || 'Listing folders…'}</span>
                    <span className="scan-percent-text">{scanProgress.itemsScanned || 0} items</span>
                  </div>
                )}
              </div>
            ) : scanError ? (
              <div className="scan-error-status" role="alert">
                <div className="scan-error-title">Scan could not be completed</div>
                <div className="scan-error-message">{scanError}</div>
                <div className="scan-error-actions">
                  <button className="mac-action-btn" onClick={() => setViewState('drives')}>Back to Disks</button>
                  <button className="mac-action-btn" onClick={() => handleScanDrive(currentDrive)}>Try Again</button>
                </div>
              </div>
            ) : currentViewNode ? (
              <>
                <SunburstChart
                  data={chartNode}
                  onSelectNode={node => navigateTo(resolveByPath(scannedTree, node.path) || node)}
                  onCenterClick={navigateUp}
                  onNeedChildren={handleChartNeedChildren}
                  setHoveredNode={handleHoverNode}
                  onContextMenu={handleContextMenu}
                  highlightedPath={highlightedPath}
                  keyboardNavigationActive={keyboardNavigationActive}
                  colorAssignments={chartColorAssignments}
                  theme={theme}
                  accent={themeAccent}
                  collectedPaths={collectedPaths}
                  centerValue={formatBytes(centerBytes).split(' ')[0]}
                  centerUnit={formatBytes(centerBytes).split(' ')[1]}
                  freeFraction={chartFreeFraction}
                  freeValue={chartFreeValue}
                  freeUnit={chartFreeUnit}
                  lockedHiddenHoverPath={lockedHiddenHoverPath}
                />
              </>
            ) : null}

            {/* Collector Container (local trees only) */}
            {!cloudView && (
            <div className="collector-wrapper">
              {/* Expanded Collector Items List */}
              {collectorExpanded && collector.length > 0 && (
                <div className="collector-drawer">
                  <div className="collector-drawer-header">
                    <span>Collected Items ({collector.length})</span>
                    <button className="collector-drawer-clear" onClick={() => setCollector([])}>Clear all</button>
                  </div>
                  <div className="collector-items-list">
                    {collector.map((item, idx) => (
                      <div key={idx} className="collector-item-group">
                        <div className="collector-item-row">
                          <div className="collector-item-info">
                            {item.type === 'directory' ? <Folder size={12} color="#3b82f6" /> : <FileText size={12} color="#71717a" />}
                            <CrawlLabel name={item.name} className="collector-item-name" />
                          </div>
                          <div className="collector-item-right">
                            <span className="collector-item-size">{formatBytes(item.size)}</span>
                            <button
                              className="collector-quicklook-btn"
                              title="Quick Look"
                              aria-label={`Quick Look ${item.name}`}
                              onClick={event => { event.stopPropagation(); void handleQuickLook(item); }}
                            >
                              <Eye size={12} />
                            </button>
                            <button
                              className="collector-remove-btn"
                              title="Remove from collector"
                              onClick={(e) => {
                                e.stopPropagation();
                                removeFromCollector(item.path);
                              }}
                            >
                              <X size={12} />
                            </button>
                          </div>
                        </div>
                        {item.relatedResources?.length > 0 && (
                          <div className="collector-related-list">
                            <div className="collector-related-header">
                              <div className="collector-related-heading">Related app resources — review individually</div>
                              <button
                                className="collector-related-add-all"
                                title="Add all related resources separately"
                                onClick={async event => {
                                  event.stopPropagation();
                                  for (const resource of item.relatedResources) await collectItem(resource);
                                }}
                              >Add All</button>
                            </div>
                            {item.relatedResources.map(resource => (
                              <div key={resource.path} className="collector-related-row" title={resource.path}>
                                <span className="collector-related-branch">↳</span>
                                {resource.type === 'directory' ? <Folder size={11} /> : <FileText size={11} />}
                                <span className="collector-related-name">{resource.name}</span>
                                <span className="collector-related-relation">{resource.relation}</span>
                                <span className="collector-related-size">{formatBytes(resource.size)}</span>
                                <button
                                  className="collector-related-add"
                                  title="Add this related resource separately"
                                  onClick={event => { event.stopPropagation(); void collectItem(resource); }}
                                >+</button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Collector Drop Target Bar */}
              <div
                className={`collector-target ${isDragOver ? 'drag-over' : ''}`}
                onDrop={handleDrop}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onClick={() => {
                  if (collector.length > 0) setCollectorExpanded(prev => !prev);
                }}
              >
                <div className="collector-ring-icon">
                  <div className="collector-ring-inner" />
                </div>
                <span className={`collector-text ${collector.length > 0 ? 'collector-has-items' : ''}`}>
                  {collector.length > 0
                    ? `${collector.length} item${collector.length > 1 ? 's' : ''} (${formatBytes(totalCollectorSize)}) ${collectorExpanded ? '▲' : '▼'}`
                    : 'Drag and drop files here to collect them'}
                </span>

                {/* Purge / Countdown Action */}
                {collector.length > 0 && (
                  <div className="collector-actions" onClick={e => e.stopPropagation()}>
                    {countdown === null ? (
                      <button className="collector-purge-btn" onClick={startPurgeCountdown}>
                        <Trash2 size={12} /> Move to Trash
                      </button>
                    ) : (
                      <div className="countdown-bar">
                        <span>Deleting in <span className="countdown-sec">{countdown}</span>s</span>
                        <button className="countdown-cancel-btn" onClick={cancelPurge} title="Cancel deletion">
                          <RotateCcw size={11} /> Undo
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
            )}

            {/* Cloud basket (cloud view only) — a container SEPARATE from the local
                Collector. Items here are cloud-only and can only be moved to the
                provider's Trash, never deleted locally. */}
            {cloudView && (
              <div className="cloud-basket-wrapper">
                {cloudBasketOpen && cloudBasket.length > 0 && (
                  <div className="cloud-basket-drawer">
                    <div className="cloud-basket-drawer-header">
                      <span>Cloud basket ({cloudBasket.length})</span>
                      <button className="cloud-basket-clear" onClick={() => { if (cloudBasketRef.current.length) recordCloudBasketUndo(); setCloudBasket([]); }}>Clear all</button>
                    </div>
                    <div className="cloud-basket-hint">
                      {cloudBasketDownloaded > 0
                        ? `${formatBytes(totalCloudBasketLocal)} of ${formatBytes(totalCloudBasketSize)} on this Mac · ${cloudBasketDownloaded} of ${cloudBasket.length} downloaded · trashing does not reclaim local disk`
                        : 'None downloaded locally · trashing removes them from the cloud'}
                    </div>
                    <div className="cloud-basket-items">
                      {cloudBasket.map(entry => (
                        <div key={entry.path} className="cloud-basket-row" title={entry.path}>
                          {entry.type === 'directory' ? <Folder size={12} color="#3b82f6" /> : <FileText size={12} color="#71717a" />}
                          <span className="cloud-basket-name">{entry.name}</span>
                          {(Number(entry.localBytes) || 0) > 0 && (
                            <span className="cloud-basket-badge" title="Stored on this Mac">{formatBytes(Number(entry.localBytes))}</span>
                          )}
                          <span className="cloud-basket-size">{formatBytes(Number(entry.size) || 0)}</span>
                          <button className="cloud-basket-remove" title="Remove from basket" onClick={() => removeFromCloudBasket(entry.path)}><X size={12} /></button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div
                  className={`cloud-basket-target ${cloudBasketDragOver ? 'drag-over' : ''}`}
                  onDrop={handleCloudBasketDrop}
                  onDragOver={handleCloudBasketDragOver}
                  onDragLeave={handleCloudBasketDragLeave}
                  onClick={() => { if (cloudBasket.length) setCloudBasketOpen(prev => !prev); }}
                >
                  <span className={`cloud-basket-text ${cloudBasket.length ? 'has-items' : ''}`}>
                    {cloudBasket.length > 0
                      ? `${cloudBasket.length} item${cloudBasket.length > 1 ? 's' : ''} (${formatBytes(totalCloudBasketSize)}) ${cloudBasketOpen ? '▲' : '▼'}`
                      : `Add cloud items here to move them to ${cloudDestination}`}
                  </span>
                  {cloudBasket.length > 0 && (
                    <div className="cloud-basket-actions" onClick={e => e.stopPropagation()}>
                      <button className="cloud-basket-trash-btn" onClick={openCloudTrashConfirm}>
                        <Trash2 size={12} /> Move to {cloudDestination}
                      </button>
                    </div>
                  )}
                </div>

                {cloudTrashRunning && (
                  <div className="cloud-basket-progress" role="status" aria-live="polite">
                    <div className="cloud-basket-progress-bar">
                      <div className="cloud-basket-progress-fill" style={{ width: `${cloudTrashProgress?.total ? Math.round((cloudTrashProgress.done / cloudTrashProgress.total) * 100) : 0}%` }} />
                    </div>
                    <span>{cloudTrashProgress?.done || 0} / {cloudTrashProgress?.total || cloudBasket.length}{cloudTrashProgress?.currentName ? ` · ${cloudTrashProgress.currentName}` : ''}</span>
                    <button className="cloud-basket-cancel" onClick={() => { void cancelCloudTrash(); }}>Cancel</button>
                  </div>
                )}

                {cloudTrashResult && !cloudTrashRunning && (
                  <div className="cloud-basket-result">
                    <div className="cloud-basket-result-line">
                      {cloudTrashResult.error
                        ? `Cloud trash failed: ${cloudTrashResult.error}`
                        : `${cloudTrashResult.succeeded} ${cloudRecovery.moved}${cloudTrashResult.failed ? `, ${cloudTrashResult.failed} failed` : ''}${cloudTrashResult.canceled ? ' (cancelled)' : ''}.`}
                    </div>
                    {cloudTrashResult.succeeded > 0 && (
                      <div className="cloud-basket-result-note">
                        {cloudRecovery.note}
                      </div>
                    )}
                    {cloudTrashResult.failed > 0 && (
                      <div className="cloud-basket-result-failures">
                        Failed: {cloudTrashResult.results.filter(entry => !entry.success).slice(0, 8).map(entry => `${entry.name}${entry.error ? ` (${entry.error})` : ''}`).join(', ')}
                        {cloudTrashResult.failed > 8 ? ` … +${cloudTrashResult.failed - 8} more` : ''}
                      </div>
                    )}
                    <div className="cloud-basket-result-actions">
                      {cloudProviderName === 'Google Drive' && (
                        <button onClick={() => { void window.electronAPI?.openExternalUrl?.(cloudTrashUrl); }}>Open {cloudDestination}</button>
                      )}
                      <button onClick={() => setCloudTrashResult(null)}>Dismiss</button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {terminalOpen && (
              <div
                className={`terminal-drawer ${terminalExpanded ? 'terminal-expanded' : ''}`}
                ref={terminalDrawerRef}
                style={terminalExpanded
                  ? { left: '0px', top: '0px', width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none' }
                  : { left: `${terminalFrame.left}px`, top: `${terminalFrame.top}px` }}
                onClick={event => event.stopPropagation()}
              >
                <div
                  className="terminal-drawer-header"
                  onPointerDown={event => {
                    if (event.target.closest('button')) return;
                    // An expanded drawer fills its panel; dragging it out of that
                    // state would need a size to restore to, so it stays put.
                    if (terminalExpanded) return;
                    const drawer = event.currentTarget.parentElement;
                    const area = drawer?.parentElement;
                    if (!drawer || !area) return;
                    const areaRect = area.getBoundingClientRect();
                    const drawerRect = drawer.getBoundingClientRect();
                    terminalDragRef.current = {
                      startX: event.clientX,
                      startY: event.clientY,
                      left: drawerRect.left - areaRect.left,
                      top: drawerRect.top - areaRect.top,
                      drawerWidth: drawerRect.width,
                      drawerHeight: drawerRect.height,
                      bounds: { width: areaRect.width, height: areaRect.height }
                    };
                    event.currentTarget.setPointerCapture?.(event.pointerId);
                  }}
                >
                  <span>Terminal</span>
                  <span className={`terminal-readonly-badge ${terminalAdminMode ? 'terminal-readwrite-badge' : ''}`}>{terminalAdminMode ? 'READ & WRITE' : 'READ ONLY'}</span>
                  <div className="terminal-header-actions">
                    <button
                      className="terminal-expand"
                      type="button"
                      title={terminalExpanded ? 'Restore the Terminal size' : 'Expand the Terminal to fill the panel'}
                      aria-label={terminalExpanded ? 'Restore the Terminal size' : 'Expand the Terminal to fill the panel'}
                      aria-pressed={terminalExpanded}
                      onClick={() => setTerminalExpanded(value => !value)}
                    >
                      {terminalExpanded ? <Minimize2 size={13} /> : <AspectRatioIcon size={13} />}
                    </button>
                    <button className="terminal-close" title="Hide Terminal" onClick={() => { void revokeTerminalAdmin(); setTerminalHelperHoverKey(null); setTerminalOpen(false); }}>×</button>
                  </div>
                </div>
                <div className="terminal-command-presets" aria-label={terminalAdminMode ? 'Read and write terminal command helpers' : 'Safe terminal command helpers'}>
                  {(terminalAdminMode ? [...TERMINAL_COMMAND_PRESETS, ...TERMINAL_ADMIN_COMMAND_PRESETS] : TERMINAL_COMMAND_PRESETS).map(preset => (
                    <button
                      key={preset.command}
                      className="terminal-command-preset"
                      title={preset.help}
                      aria-label={preset.help}
                      onMouseEnter={() => setTerminalHelperHoverKey(preset.command)}
                      onMouseLeave={() => setTerminalHelperHoverKey(null)}
                      onFocus={() => setTerminalHelperHoverKey(preset.command)}
                      onBlur={() => setTerminalHelperHoverKey(null)}
                      onClick={() => { setTerminalCommand(preset.command); setTerminalCursor(preset.command.length); setTerminalHistoryIndex(-1); setTerminalSuggestionDismissed(false); setTerminalHelpKey(preset.command); }}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                {terminalHelperHoverKey && (() => {
                  const allTerminalPresets = [...TERMINAL_COMMAND_PRESETS, ...TERMINAL_ADMIN_COMMAND_PRESETS];
                  const preset = allTerminalPresets.find(item => item.command === terminalHelperHoverKey)
                    || allTerminalPresets.find(item => item.command === terminalHelpKey)
                    || allTerminalPresets[0];
                  const isAdminHelper = TERMINAL_ADMIN_COMMAND_PRESETS.some(item => item.command === preset.command);
                  return (
                    <div className="terminal-command-help" role="tooltip">
                      <div className="terminal-help-title"><code>{preset.syntax}</code><span>{isAdminHelper ? 'Read & write helper' : 'Read-only helper'}</span></div>
                      <div><strong>Purpose:</strong> {preset.purpose}</div>
                      <div><strong>Options:</strong> {preset.options}</div>
                      <div><strong>Examples:</strong><pre>{preset.examples}</pre></div>
                    </div>
                  );
                })()}
                <pre
                  className="terminal-output"
                  ref={terminalOutputRef}
                  onDragOver={handleTerminalPathDragOver}
                  onDrop={handleTerminalPathDrop}
                >{terminalOutput === null ? 'Safe commands: pwd · ls -la · du -sh · df -h · clear' : terminalOutput}</pre>
                <div className="terminal-drawer-note">
                  {terminalAdminMode
                    ? 'Admin writes are unlocked for this app session. Only allowlisted commands run.'
                    : (
                      <>
                        Admin writes are locked. Click{' '}
                        <button className="terminal-admin-link" type="button" onClick={() => { setTerminalAdminError(null); setTerminalAdminPromptOpen(true); }}>admin</button>{' '}
                        to enter your macOS password — not in the command field.
                      </>
                    )}
                  {' '}Read-only commands and clear always work.
                  {terminalAdminMode && <button className="terminal-lock-btn" type="button" onClick={() => { void revokeTerminalAdmin(); }}>Lock</button>}
                </div>
                {terminalAdminPromptOpen && !terminalAdminMode && (
                  <div className="terminal-admin-prompt">
                    <label htmlFor="terminal-admin-password">Administrator password</label>
                    <input
                      id="terminal-admin-password"
                      type="password"
                      value={terminalAdminPassword}
                      onChange={event => setTerminalAdminPassword(event.target.value)}
                      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); void authorizeTerminalAdmin(); } }}
                      autoComplete="current-password"
                      autoFocus
                    />
                    <button type="button" onClick={() => { void authorizeTerminalAdmin(); }} disabled={!terminalAdminPassword}>Unlock</button>
                    <button type="button" onClick={() => { setTerminalAdminPromptOpen(false); setTerminalAdminPassword(''); setTerminalAdminError(null); setTerminalPendingAdminCommand(null); }}>Cancel</button>
                    {terminalAdminError && <span className="terminal-admin-error">{terminalAdminError}</span>}
                  </div>
                )}
                <div
                  className="terminal-command-row"
                  onDragOver={handleTerminalPathDragOver}
                  onDrop={handleTerminalPathDrop}
                >
                  <span className="terminal-prompt">›</span>
                  <div className="terminal-command-field">
                    <input
                      ref={terminalInputRef}
                      className={`terminal-command-input ${terminalGhost ? 'has-ghost' : ''}`}
                      value={terminalCommand}
                      onChange={event => {
                        recordTypingUndo(terminalCommand, terminalCursor);
                        setTerminalCommand(event.target.value);
                        setTerminalCursor(event.target.selectionEnd ?? event.target.value.length);
                        setTerminalHistoryIndex(-1);
                        setTerminalSuggestionIndex(0);
                        setTerminalSuggestionDismissed(false);
                      }}
                      onSelect={event => setTerminalCursor(event.target.selectionEnd ?? 0)}
                      onScroll={event => { if (terminalGhostRef.current) terminalGhostRef.current.scrollLeft = event.target.scrollLeft; }}
                      onFocus={event => { setTerminalInputFocused(true); setTerminalCursor(event.target.selectionEnd ?? 0); }}
                      onBlur={() => setTerminalInputFocused(false)}
                      onKeyDown={handleTerminalCommandKeyDown}
                      aria-label={terminalAdminMode ? 'Read and write terminal command' : 'Read-only terminal command'}
                      role="combobox"
                      aria-expanded={terminalSuggestionsOpen}
                      aria-autocomplete="list"
                      spellCheck="false"
                      autoCapitalize="off"
                      autoCorrect="off"
                    />
                    {terminalGhost && (
                      <div className="terminal-command-ghost" aria-hidden="true" ref={terminalGhostRef}>
                        <span>{terminalCommand.slice(0, terminalCursor)}</span>
                        <span className="terminal-ghost-suffix">{terminalGhost}</span>
                        <span>{terminalCommand.slice(terminalCursor)}</span>
                      </div>
                    )}
                    {terminalSuggestionsOpen && (
                      <div className="terminal-suggestions" role="listbox" aria-label="Command completions">
                        {terminalCompletions.suggestions.map((suggestion, index) => (
                          <button
                            key={`${suggestion.kind}:${suggestion.value}`}
                            type="button"
                            role="option"
                            ref={index === terminalActiveSuggestion ? terminalActiveOptionRef : null}
                            aria-selected={index === terminalActiveSuggestion}
                            className={`terminal-suggestion ${index === terminalActiveSuggestion ? 'active' : ''}`}
                            onMouseDown={event => event.preventDefault()}
                            onMouseEnter={() => setTerminalSuggestionIndex(index)}
                            onClick={() => acceptTerminalSuggestion(index)}
                          >
                            <span className={`terminal-suggestion-kind ${suggestion.kind}`}>
                              {suggestion.kind === 'directory' ? '▸'
                                : suggestion.kind === 'command' ? '›'
                                  : suggestion.kind === 'flag' ? '–' : '·'}
                            </span>
                            <span className="terminal-suggestion-label">{suggestion.label}</span>
                            <span className="terminal-suggestion-detail">{suggestion.detail}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <button className="terminal-run-btn" onClick={() => { void runTerminalCommand(); }} disabled={terminalBusy}>
                    {terminalBusy ? 'Running…' : 'Run'}
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Chart ↔ file list: drag (or arrow keys) to rebalance the two panes. */}
          <div
            className="pane-divider"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize the chart and the file list"
            aria-valuenow={Math.round(paneLayout.chartShare * 100)}
            aria-valuemin={PANE_CHART_MIN * 100}
            aria-valuemax={PANE_CHART_MAX * 100}
            tabIndex={0}
            onPointerDown={event => startPaneDrag('chart', event)}
            onKeyDown={event => resizePaneWithKey('chart', event)}
          />

          {/* Legend / File List */}
          <div className="legend-area" style={{ flex: `${1 - paneLayout.chartShare} 1 0` }}>
            <div className="legend-header">
              <div className="legend-title">
                <CrawlLabel
                  name={liveHeaderNode?.name || (loading ? currentDrive?.name || 'Scanning…' : '')}
                  className="legend-title-crawl"
                  active={Boolean(hoveredNode)}
                />
                {currentArchiveStatus?.status === 'loading' && (
                  <span className="legend-preview-badge archive-status-loading"> {currentArchiveStatus.message}</span>
                )}
                {currentArchiveStatus?.status === 'ready' && (
                  <span className="legend-preview-badge archive-status-ready"> {currentArchiveStatus.message}</span>
                )}
                {currentArchiveStatus?.status === 'error' && (
                  <span className="legend-preview-badge archive-status-error" title={currentArchiveStatus.message}> Archive Viewer error</span>
                )}
                {folderWatchState.updating && (
                  <span className="folder-watch-badge updating" title="The open folder is being reconciled with the filesystem"> Updating…</span>
                )}
                {!folderWatchState.updating && folderWatchState.error && (
                  <span className="folder-watch-badge error" title={folderWatchState.error}> Watch error</span>
                )}
                {!folderWatchState.updating && !folderWatchState.error && folderWatchState.active && (
                  <span className="folder-watch-badge" title="Changes in this open folder are monitored and reconciled"> Live</span>
                )}
              </div>
              <div className="legend-header-actions">
                <div className={`legend-total ${headerSizeLabel.partial ? 'partial' : ''}`} title={headerSizeLabel.title || undefined}>
                                        {loading ? '' : headerSizeLabel.text}

                </div>
                <button
                  className={`view-options-trigger ${viewOptionsOpen ? 'active' : ''} ${filtersActive ? 'filters-active' : ''}`}
                  title={filtersActive ? 'Sort and filter (active)' : 'Sort and filter'}
                  aria-label="Sort and filter"
                  aria-expanded={viewOptionsOpen}
                  onClick={event => {
                    event.stopPropagation();
                    setSmartCleanMenuOpen(false);
                    setThemesOpen(false);
                    setViewOptionsOpen(open => !open);
                  }}
                >
                  <ListFilter size={14} />
                </button>
              </div>
            </div>

            {viewOptionsOpen && (
              <div className="view-options-panel" onClick={event => event.stopPropagation()}>
                <div className="view-options-heading">Display options</div>
                <div className="view-options-grid">
                  <label>Sort by
                    <ThemedSelect
                      value={viewOptions.sortBy}
                      ariaLabel="Sort by"
                      options={[
                        { value: 'size', label: 'Size' },
                        { value: 'name', label: 'Name' },
                        { value: 'type', label: 'Type' },
                        { value: 'added', label: 'Date added' }
                      ]}
                      onChange={value => setViewOptions(options => ({ ...options, sortBy: value }))}
                    />
                  </label>
                  <button className="sort-direction-btn" onClick={() => setViewOptions(options => ({ ...options, sortDirection: options.sortDirection === 'asc' ? 'desc' : 'asc' }))}>
                    {viewOptions.sortDirection === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />}
                    {viewOptions.sortDirection === 'asc' ? 'Ascending' : 'Descending'}
                  </button>
                  <div className="view-options-type-field">
                    <div className="view-options-field-label">Type <span>{selectedTypeFilters.length ? `${selectedTypeFilters.length} selected` : 'All types'}</span></div>
                    <div className="view-type-multiselect" role="group" aria-label="Filter by one or more object types">
                      {TYPE_FILTER_OPTIONS.map(([value, label]) => (
                        <label key={value} className="view-type-option">
                          <input
                            type="checkbox"
                            checked={selectedTypeFilters.includes(value)}
                            onChange={() => toggleTypeFilter(value)}
                          />
                          <span>{label}</span>
                        </label>
                      ))}
                      {cloudView && (
                        <>
                          <div className="view-type-separator" aria-hidden="true" />
                          <label className="view-type-option">
                            <input
                              type="checkbox"
                              checked={Boolean(viewOptions.cloudOffline)}
                              onChange={event => setViewOptions(options => ({ ...options, cloudOffline: event.target.checked }))}
                            />
                            <span>Available Offline</span>
                          </label>
                          <label className="view-type-option">
                            <input
                              type="checkbox"
                              checked={Boolean(viewOptions.cloudOnline)}
                              onChange={event => setViewOptions(options => ({ ...options, cloudOnline: event.target.checked }))}
                            />
                            <span>Available Online</span>
                          </label>
                        </>
                      )}
                    </div>
                  </div>
                  <label>Minimum size
                    <ThemedSelect
                      value={viewOptions.sizeFilter}
                      ariaLabel="Minimum size"
                      options={[
                        { value: 'all', label: 'Any size' },
                        { value: '1mb', label: '1 MB+' },
                        { value: '100mb', label: '100 MB+' },
                        { value: '1gb', label: '1 GB+' }
                      ]}
                      onChange={value => setViewOptions(options => ({ ...options, sizeFilter: value }))}
                    />
                  </label>
                  <label>Modified
                    <ThemedSelect
                      value={viewOptions.dateFilter}
                      ariaLabel="Modified"
                      options={[
                        { value: 'all', label: 'Any date' },
                        { value: '1', label: 'Last 24 hours' },
                        { value: '7', label: 'Last 7 days' },
                        { value: '30', label: 'Last 30 days' },
                        { value: '365', label: 'Last year' }
                      ]}
                      onChange={value => setViewOptions(options => ({ ...options, dateFilter: value }))}
                    />
                  </label>
                  <label className="view-options-search">Name contains
                    <input value={viewOptions.nameQuery} onChange={event => setViewOptions(options => ({ ...options, nameQuery: event.target.value }))} placeholder="Search names" />
                  </label>
                </div>
                <button className="view-options-reset" onClick={() => setViewOptions(DEFAULT_VIEW_OPTIONS)}>Reset filters</button>
              </div>
            )}

            <div className="legend-list" ref={contentListRef}>
              {visibleChildren.map((item, idx) => {
                const color = colorAssignments[item.path] || getNodeColor(item, idx, themeAccent);
                const isHigh = highlightedPath === item.path;
                const sizeLabel = nodeSizeLabel(item, formatBytes);
                return (
                  <div
                    key={idx}
                    className={`legend-row ${isHigh ? 'highlighted' : ''}`}
                    data-tree-path={item.path || undefined}
                    title={item.name}
                    draggable={item.path && !item.path.startsWith('__')}
                    onDragStart={e => {
                      if (!item.path || item.path.startsWith('__')) { e.preventDefault(); return; }
                      e.dataTransfer.setData('application/json', JSON.stringify(item));
                      e.dataTransfer.setData('text/plain', item.path);
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    onClick={() => {
                      setTreeSelectionPath(item.path);
                      setFocusedNode(item);
                      const archiveIsOpen = isArchiveNode(item) && packageContentsShown[item.path]
                        && Boolean(archiveContentsByPath[item.path]?.length || item.children?.length);
                      if (item.type === 'directory' || item.type === 'special' || archiveIsOpen) navigateTo(item);
                    }}
                    onMouseEnter={() => {
                      keyboardNavigationRef.current = false;
                      quickLookKeyboardPriorityRef.current = false;
                      setKeyboardNavigationActive(false);
                      setTreeSelectionPath(item.path);
                      setHighlightedPath(item.path);
                      setFocusedNode(item);
                      setPointerNode(item);
                    }}
                    onMouseLeave={() => {
                      setHighlightedPath(null);
                      setPointerNode(null);
                    }}
                    onContextMenu={e => handleContextMenu(e, item)}
                  >
                    <div className="legend-left">
                      <div className="dot" style={{ backgroundColor: color }} />
                      {item.type === 'directory'
                        ? <Folder size={13} color={color} style={{ opacity: 0.8 }} />
                        : <FileText size={13} color={monoTheme ? color : '#71717a'} style={{ opacity: 0.7 }} />}
                      <CrawlLabel
                        name={item.name}
                        active={isHigh}
                        className={item.name === 'hidden space...' ? 'special' : item.type === 'file' ? 'dim' : ''}
                      />
                    </div>
                    <div className="legend-right">
                      {cloudView && !cloudLocalSizes && Number(item.localBytes) > 0 && (
                        <span
                          className="legend-local-badge"
                          title={`${formatBytes(Number(item.localBytes))} stored on this Mac — not the cloud size`}
                        >
                          {formatBytes(Number(item.localBytes))}
                        </span>
                      )}
                      <span className={`legend-val ${sizeLabel.partial ? 'partial' : ''}`} title={sizeLabel.title || undefined}>{sizeLabel.text}</span>
                      <button
                        className="legend-add-btn"
                        title={cloudView ? `Add to ${cloudDestination} basket` : 'Add to collector'}
                        disabled={cloudView ? !canCloudBasket(item) : !getRiskInfo(item).canDelete}
                        onClick={e => {
                          e.stopPropagation();
                          if (cloudView) addToCloudBasket(item);
                          else void collectItem(item);
                        }}
                      >+</button>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Summary footer: pinned to the bottom so the legend totals stay on
                screen while the list scrolls. */}
            <div className="legend-footer">
              <div className="legend-divider" />
              {cloudView && (
                <>
                  {!cloudLocalSizes && (
                    <div className="legend-row static">
                      <div className="legend-left">
                        <div className="dot" style={{ backgroundColor: '#38bdf8' }} />
                        <span className="legend-label dim">cloud content (not on-disk)</span>
                      </div>
                      <span
                        className={`legend-val ${headerSizeLabel.partial ? 'partial' : ''}`}
                        title={headerSizeLabel.title || undefined}
                      >{headerSizeLabel.text}</span>
                    </div>
                  )}
                  {headerLocalBytes > 0 && (
                    <div className="legend-row static legend-local-total">
                      <div className="legend-left">
                        <div className="dot" style={{ backgroundColor: '#60a5fa' }} />
                        <span className="legend-label dim">on this Mac</span>
                      </div>
                      <span
                        className={`legend-val ${headerSizeLabel.partial ? 'partial' : ''}`}
                        title="Bytes of this view actually stored on this Mac — not the cloud size"
                      >{headerSizeLabel.partial ? '≥ ' : ''}{formatBytes(headerLocalBytes)}</span>
                    </div>
                  )}
                </>
              )}
              {currentDrive && !cloudView && (
                <>
                  <div className="legend-row static">
                    <div className="legend-left">
                      <div className="dot" style={{ backgroundColor: '#52525b' }} />
                      <span className="legend-label dim">free space</span>
                    </div>
                    <span className="legend-val">{formatBytes(currentDrive.free)}</span>
                  </div>
                  <div className="legend-row static">
                    <div className="legend-left">
                      <span className="legend-tilde">~</span>
                      <span className="legend-label dim">total capacity</span>
                    </div>
                    <span className="legend-val">{formatBytes(currentDrive.total)}</span>
                  </div>
                </>
              )}
            </div>
          </div>

          {detailsOpen && (
            <>
              {/* File list ↔ inspector */}
              <div
                className="pane-divider"
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize the file list and the inspector"
                aria-valuenow={Math.round(paneLayout.inspector)}
                aria-valuemin={PANE_INSPECTOR_MIN}
                aria-valuemax={PANE_INSPECTOR_MAX}
                tabIndex={0}
                onPointerDown={event => startPaneDrag('inspector', event)}
                onKeyDown={event => resizePaneWithKey('inspector', event)}
              />
              <div className="details-pane" style={{ flex: `0 0 ${paneLayout.inspector}px` }}>
                <DetailsSidebar
                  node={focusedLiveNode}
                  metadata={itemDetails}
                  loading={detailsLoading}
                  risk={getRiskInfo(focusedLiveNode)}
                  categoryDescription={getCategoryDescription(focusedLiveNode)}
                  onAddToCollector={collectItem}
                  onQuickLook={handleQuickLook}
                  onRevealInFinder={itemPath => window.electronAPI?.revealInFinder(itemPath)}
                  onTogglePackageContents={togglePackageContents}
                  packageContentsShown={Boolean(packageContentsShown[focusedLiveNode?.path])}
                  packageContentsStatus={packageContentsStatus[focusedLiveNode?.path]}
                  onOpenFullDiskAccessSettings={() => { void window.electronAPI?.openFullDiskAccessSettings?.(); }}
                  onRequestHiddenSpaceAccess={node => hiddenSpaceAdminAuthorized ? lockHiddenSpace(node) : openHiddenSpace(node)}
                  hiddenSpaceUnlocked={hiddenSpaceAdminAuthorized}
                />
              </div>
            </>
          )}
          <DebugDownbar
            terminalOpen={terminalOpen}
            onToggleTerminal={() => setTerminalOpen(open => !open)}
            onLoggingEnabled={handleCapacityCaptureStart}
          />
        </div>
      )}

      {hiddenSpaceAdminPromptOpen && (
        <div className="hidden-space-admin-backdrop" role="presentation" onClick={event => event.stopPropagation()}>
          <section className="hidden-space-admin-dialog" role="dialog" aria-modal="true" aria-labelledby="hidden-space-admin-title">
            <div className="onboarding-kicker">PROTECTED SYSTEM DATA</div>
            <h2 id="hidden-space-admin-title">Unlock Hidden Space</h2>
            <p>Administrator authorization is required to inspect one level of system-managed hidden space. This does not unlock deletion or Terminal write commands.</p>
            <form onSubmit={event => { event.preventDefault(); void authorizeHiddenSpace(); }}>
              <label htmlFor="hidden-space-admin-password">Administrator password</label>
              <input
                id="hidden-space-admin-password"
                type="password"
                value={hiddenSpaceAdminPassword}
                onChange={event => setHiddenSpaceAdminPassword(event.target.value)}
                autoComplete="current-password"
                autoFocus
              />
              <div className="hidden-space-admin-actions">
                <button type="submit" disabled={!hiddenSpaceAdminPassword}>Unlock</button>
                <button type="button" onClick={() => { setHiddenSpaceAdminPromptOpen(false); setHiddenSpaceAdminPassword(''); setHiddenSpaceAdminError(null); hiddenSpacePendingNodeRef.current = null; }}>Cancel</button>
              </div>
              {hiddenSpaceAdminError && <div className="terminal-admin-error" role="alert">{hiddenSpaceAdminError}</div>}
            </form>
          </section>
        </div>
      )}

      {/* ── Styled context menu: also used in Matrix because native menus cannot inherit CSS ── */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className={`ctx-menu ${matrixTheme ? 'ctx-menu-matrix' : ''}`}
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onClick={e => e.stopPropagation()}
        >
          <div className="ctx-item ctx-title">{contextMenu.item.name}</div>
          <div className="ctx-separator" />
          <div className={`ctx-item ${['file', 'directory', 'symlink'].includes(contextMenu.item.type) ? '' : 'disabled'}`} onClick={() => {
            if (!['file', 'directory', 'symlink'].includes(contextMenu.item.type)) return;
            void handleQuickLook(contextMenu.item);
            setContextMenu(null);
          }}>◉ Quick Look</div>
          <div
            className={`ctx-item ${window.electronAPI?.askSiri ? '' : 'disabled'}`}
            onClick={() => {
              if (window.electronAPI?.askSiri) void window.electronAPI.askSiri(contextMenu.item);
              setContextMenu(null);
            }}
          >◌ Ask Siri…</div>
          <div className="ctx-item" onClick={() => {
            if (window.electronAPI?.revealInFinder) void window.electronAPI.revealInFinder(contextMenu.item.path);
            setContextMenu(null);
          }}>⌕ Reveal in Finder</div>
          {!cloudView && (
            <div
              className={`ctx-item ${['file', 'directory', 'symlink'].includes(contextMenu.item.type) && getRiskInfo(contextMenu.item).canDelete ? '' : 'disabled'}`}
              title="Move the item to another folder and leave a symlink at its current path"
              onClick={() => {
                const item = contextMenu.item;
                if (!['file', 'directory', 'symlink'].includes(item.type) || !getRiskInfo(item).canDelete) return;
                void handleMoveAndSymlink(item);
              }}
            >⇄ Move & Symlink…</div>
          )}
          <div className="ctx-item" onClick={() => { void handleContextGetInfo(contextMenu.item); }}>ⓘ Get Info</div>
          <div className="ctx-item" onClick={() => { void handleContextOpenWith(contextMenu.item); }}>{contextOpenWith?.path === contextMenu.item.path ? '▾ Open with…' : '▸ Open with…'}</div>
          {contextOpenWith?.path === contextMenu.item.path && (
            <div className="ctx-submenu">
              {contextOpenWith.loading && <div className="ctx-item disabled">Loading compatible apps…</div>}
              {!contextOpenWith.loading && contextOpenWith.apps.length === 0 && <div className="ctx-item disabled">No compatible apps found</div>}
              {!contextOpenWith.loading && contextOpenWith.apps.map(application => (
                <div key={application.appPath} className="ctx-item ctx-subitem" onClick={() => {
                  void window.electronAPI?.openWithApplication?.(application.appPath, contextMenu.item.path);
                  setContextMenu(null);
                  setContextOpenWith(null);
                }}>{application.label}</div>
              ))}
              {!contextOpenWith.loading && <div className="ctx-item ctx-subitem" onClick={() => {
                void window.electronAPI?.chooseOtherApplication?.(contextMenu.item.path);
                setContextMenu(null);
                setContextOpenWith(null);
              }}>Other…</div>}
            </div>
          )}
          {isPackageContainerNode(contextMenu.item) && (
            <div className="ctx-item" onClick={() => {
              void togglePackageContents(contextMenu.item);
              setContextMenu(null);
            }}>
              {packageContentsShown[contextMenu.item.path] ? '▤ Hide Package Contents' : '▤ Show Package Contents'}
            </div>
          )}
          {cloudView ? (
            <div
              className={`ctx-item ${canCloudBasket(contextMenu.item) ? '' : 'disabled'}`}
              onClick={() => {
                if (canCloudBasket(contextMenu.item)) addToCloudBasket(contextMenu.item);
                setContextMenu(null);
              }}
            >
              {canCloudBasket(contextMenu.item) ? `+ Add to ${cloudDestination} basket` : '⊘ Not a cloud item'}
            </div>
          ) : (
            <div
              className={`ctx-item danger ${getRiskInfo(contextMenu.item).canDelete ? '' : 'disabled'}`}
              onClick={() => {
                if (getRiskInfo(contextMenu.item).canDelete) void collectItem(contextMenu.item);
                setContextMenu(null);
              }}
            >
              {getRiskInfo(contextMenu.item).canDelete ? '+ Add to Collector' : '⊘ Deletion disabled'}
            </div>
          )}
        </div>
      )}

      {/* Cloud trash confirmation — a deliberate two-step gate (type the count). */}
      {cloudTrashConfirm && (
        <div className="cloud-trash-confirm-backdrop" onClick={() => setCloudTrashConfirm(null)}>
          <section
            className="cloud-trash-confirm"
            role="dialog"
            aria-modal="true"
            aria-labelledby="cloud-trash-title"
            onClick={event => event.stopPropagation()}
          >
            <div className="cloud-trash-confirm-title" id="cloud-trash-title">
              Move {cloudBasket.length} item{cloudBasket.length > 1 ? 's' : ''} ({formatBytes(totalCloudBasketSize)}) to {cloudDestination}?
            </div>
            <p className="cloud-trash-confirm-body">
              This removes them from {cloudProviderName} and every synced device. {cloudRecovery.recoverable}. This does NOT free local disk space. Shared files: items you own are removed for collaborators; items you don’t own may only lose your access.
            </p>
            <label className="cloud-trash-confirm-typed">
              Type <strong>{cloudBasket.length}</strong> to confirm
              <input
                autoFocus
                inputMode="numeric"
                value={cloudTrashConfirm.typed}
                onChange={event => setCloudTrashConfirm(previous => previous ? { ...previous, typed: event.target.value } : previous)}
              />
            </label>
            <div className="cloud-trash-confirm-actions">
              <button className="cloud-trash-confirm-cancel" onClick={() => setCloudTrashConfirm(null)}>Cancel</button>
              <button
                className="cloud-trash-confirm-go"
                disabled={String(cloudTrashConfirm.typed).trim() !== String(cloudBasket.length)}
                onClick={() => { void confirmCloudTrash(); }}
              >Move to {cloudDestination}</button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
