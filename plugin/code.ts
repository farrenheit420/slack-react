import {
  API_BASE_URL,
  EMOJI_SIZES,
  MESSAGE_TYPES,
  OPTIONS_UI_HEIGHT,
  OPTIONS_UI_WIDTH,
  STAMP_MASK_TIMEOUT_MS,
  STAMP_PADDING_RATIO,
  STAMP_ROTATION_MAX_DEG,
  STORAGE_KEYS,
  type EmojiStyleKey,
  type ImportOptions,
} from "./constants";
import { MESSAGES } from "./messages";
import { getImportOptions, normalizeImportOptions, saveImportOptions } from "./options";
import {
  clearEmojiCatalogCache,
  emojiPreviewIconUrl,
  ensureSearchEmojiCatalog,
  filterEmojiCatalog,
  peekEmojiCatalog,
  refreshEmojiCatalog,
  type CatalogEmoji,
  type EmojiSuggestion,
} from "./emojiCatalog";
import {
  filterUnicodeEmoji,
  hasUnicodeEmoji,
  mergeEmojiMatches,
  unicodeEmojiSvgUrl,
} from "./unicodeEmoji";

type Connection = {
  teamId: string;
  teamName: string;
  sessionToken: string;
};

type StampPathPoint = { x: number; y: number };

type UiToMainMessage =
  | { type: typeof MESSAGE_TYPES.UI_READY }
  | { type: typeof MESSAGE_TYPES.GET_CONNECTION }
  | { type: typeof MESSAGE_TYPES.DISCONNECT }
  | { type: typeof MESSAGE_TYPES.IMPORT_ONE; name: string; style?: EmojiStyleKey }
  | {
      type: typeof MESSAGE_TYPES.RUN_OAUTH;
      authUrl: string;
      readKey: string;
    }
  | {
      type: typeof MESSAGE_TYPES.SAVE_OPTIONS;
      size: ImportOptions["size"];
      unicodeEmojis?: ImportOptions["unicodeEmojis"];
    }
  | {
      type: typeof MESSAGE_TYPES.STAMP_MASK_PATH;
      paths: StampPathPoint[][];
    }
  | {
      type: typeof MESSAGE_TYPES.STAMP_MASK_ERROR;
      message?: string;
    };

/** When set, Connect runs in a hidden UI then imports this emoji. */
let pendingImportName: string | null = null;
/** Style used for `pendingImportName` after a hidden Connect flow. */
let pendingImportStyle: EmojiStyleKey = "default";
/** Canvas point captured when the import was requested (cursor / viewport). */
let pendingImportAnchor: Vector | null = null;
/** When true, UI auto-starts OAuth on UI_READY (hidden connect flow). */
let autoStartOauth = false;
/** Close the plugin after a hidden Connect flow finishes (success or fail). */
let closeAfterHiddenConnect = false;
/** Bumped to cancel an in-flight main-thread OAuth poll. */
let oauthPollGeneration = 0;

/** Resolves when the plugin UI iframe has posted UI_READY. */
let uiReady = false;
let uiReadyWaiters: Array<() => void> = [];

/** One-shot waiter for stamp silhouette extraction. */
let pendingStampMask: {
  resolve: (paths: StampPathPoint[][]) => void;
  reject: (err: Error) => void;
} | null = null;

const OAUTH_POLL_INTERVAL_MS = 1000;
const OAUTH_POLL_TIMEOUT_MS = 3 * 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function markUiNotReady(): void {
  uiReady = false;
}

function markUiReady(): void {
  uiReady = true;
  for (const resolve of uiReadyWaiters) resolve();
  uiReadyWaiters = [];
}

function waitForUiReady(): Promise<void> {
  if (uiReady) return Promise.resolve();
  return new Promise((resolve) => {
    uiReadyWaiters.push(resolve);
  });
}

function normalizeEmojiName(raw: string): string {
  return raw.trim().replace(/^:+|:+$/g, "").toLowerCase();
}

async function getConnection(): Promise<Connection | null> {
  const teamId = await figma.clientStorage.getAsync(STORAGE_KEYS.TEAM_ID);
  const teamName = await figma.clientStorage.getAsync(STORAGE_KEYS.TEAM_NAME);
  const sessionToken = await figma.clientStorage.getAsync(STORAGE_KEYS.SESSION_TOKEN);
  if (
    typeof teamId === "string" &&
    teamId &&
    typeof teamName === "string" &&
    typeof sessionToken === "string" &&
    sessionToken
  ) {
    return { teamId, teamName, sessionToken };
  }
  return null;
}

async function saveConnection(conn: Connection): Promise<void> {
  await figma.clientStorage.setAsync(STORAGE_KEYS.TEAM_ID, conn.teamId);
  await figma.clientStorage.setAsync(STORAGE_KEYS.TEAM_NAME, conn.teamName);
  await figma.clientStorage.setAsync(STORAGE_KEYS.SESSION_TOKEN, conn.sessionToken);
}

async function clearConnection(): Promise<void> {
  await figma.clientStorage.setAsync(STORAGE_KEYS.TEAM_ID, "");
  await figma.clientStorage.setAsync(STORAGE_KEYS.TEAM_NAME, "");
  await figma.clientStorage.setAsync(STORAGE_KEYS.SESSION_TOKEN, "");
  await clearEmojiCatalogCache();
}

function postConnectionState(conn: Connection | null): void {
  figma.ui.postMessage({
    type: MESSAGE_TYPES.CONNECTION_STATE,
    connected: !!conn,
    teamId: conn?.teamId ?? null,
    teamName: conn?.teamName ?? null,
    apiBaseUrl: API_BASE_URL,
  });
}

async function postOptionsState(): Promise<void> {
  let options = await getImportOptions();
  const conn = await getConnection();
  // Custom Only is only meaningful with a Slack session.
  if (!conn && options.unicodeEmojis === "custom-only") {
    options = { ...options, unicodeEmojis: "include" };
    await saveImportOptions(options);
  }
  figma.ui.postMessage({
    type: MESSAGE_TYPES.OPTIONS_STATE,
    ...options,
  });
}

function fitInBox(
  width: number,
  height: number,
  box: number
): { nodeWidth: number; nodeHeight: number } {
  const scale = Math.min(box / width, box / height);
  return {
    nodeWidth: Math.max(1, Math.round(width * scale)),
    nodeHeight: Math.max(1, Math.round(height * scale)),
  };
}

/** Canvas point under the cursor, or viewport center if the mouse isn't on the canvas. */
function getPlacementAnchor(): Vector {
  try {
    const cursor = figma.activeUsers[0]?.position;
    if (cursor) return { x: cursor.x, y: cursor.y };
  } catch {
    // Missing "activeusers" permission (or API unavailable) — fall back below.
  }
  return figma.viewport.center;
}

function placeAtAnchor(
  node: SceneNode,
  width: number,
  height: number,
  anchor: Vector
): void {
  node.x = anchor.x - width / 2;
  node.y = anchor.y - height / 2;
}

/** Child constraints so resizing the parent scales content (not stretch). */
function setScaleConstraints(node: SceneNode): void {
  if (!("constraints" in node)) return;
  try {
    (node as SceneNode & ConstraintMixin).constraints = {
      horizontal: "SCALE",
      vertical: "SCALE",
    };
  } catch {
    // Ignored for auto-layout parents / unsupported contexts.
  }
}

/** Keep width/height proportional when the user resizes on-canvas. */
function lockProportionalScale(node: SceneNode): void {
  const n = node as SceneNode & {
    lockAspectRatio?: () => void;
    constrainProportions?: boolean;
  };
  if (typeof n.lockAspectRatio === "function") {
    n.lockAspectRatio();
  } else if ("constrainProportions" in n) {
    n.constrainProportions = true;
  }
}

/** Warm the emoji catalog in the background (connect / options / quick actions). */
function preloadEmojiCatalog(conn: Connection): void {
  void refreshEmojiCatalog(conn.teamId, conn.sessionToken).catch(() => {
    // Warmup is best-effort; search will retry.
  });
}

function applyEmojiSearchResults(
  result: {
    setSuggestions: (suggestions: EmojiSuggestion[]) => void;
    setError: (message: string) => void;
  },
  catalog: CatalogEmoji[],
  query: string,
  sessionToken: string | null,
  includeUnicode: boolean
): void {
  const customMatches = sessionToken
    ? filterEmojiCatalog(catalog, query)
    : [];
  const unicodeMatches = includeUnicode
    ? filterUnicodeEmoji(query)
    : [];

  const { matches, customNames } = includeUnicode
    ? mergeEmojiMatches(customMatches, unicodeMatches)
    : { matches: customMatches, customNames: new Set(customMatches.map((e) => e.name)) };

  if (matches.length === 0) {
    const q = normalizeEmojiName(query);
    if (!sessionToken && !includeUnicode) {
      result.setSuggestions([
        { name: "Connect to Slack…", data: "__connect__" },
      ]);
      return;
    }
    result.setError(
      q
        ? `No emoji matching “${q}”`
        : includeUnicode
          ? "Type to search emoji"
          : "Type to search custom emoji"
    );
    return;
  }

  const suggestions: EmojiSuggestion[] = matches.map((emoji) => {
    if (sessionToken && customNames.has(emoji.name)) {
      return {
        name: emoji.name,
        data: emoji.name,
        iconUrl: emojiPreviewIconUrl(sessionToken, emoji.name),
      };
    }
    return {
      name: emoji.name,
      data: emoji.name,
      iconUrl: emoji.url,
    };
  });

  result.setSuggestions(suggestions);
}

function stampDropShadow(): DropShadowEffect {
  return {
    type: "DROP_SHADOW",
    color: { r: 0, g: 0, b: 0, a: 0.18 },
    offset: { x: 0, y: 3 },
    radius: 8,
    spread: 0,
    visible: true,
    blendMode: "NORMAL",
  };
}

function randomStampRotation(): number {
  return Math.random() * STAMP_ROTATION_MAX_DEG * 2 - STAMP_ROTATION_MAX_DEG;
}

function pointsToPathData(points: StampPathPoint[]): string {
  if (points.length === 0) return "";
  const first = points[0];
  let data = `M ${first.x} ${first.y}`;
  for (let i = 1; i < points.length; i++) {
    data += ` L ${points[i].x} ${points[i].y}`;
  }
  data += " Z";
  return data;
}

function pathBounds(paths: StampPathPoint[][]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let any = false;
  for (const path of paths) {
    for (const p of path) {
      any = true;
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
  }
  if (!any) return null;
  return { minX, minY, maxX, maxY };
}

/**
 * Ask the UI iframe to dilate + trace the emoji silhouette.
 * Pass either raster `imageBytes` or `svgText` (rasterized in the UI for alpha).
 * Requires showUI to have been called; waits for UI_READY first.
 */
async function requestStampMask(args: {
  imageBytes?: Uint8Array;
  svgText?: string;
  nodeWidth: number;
  nodeHeight: number;
  padding: number;
}): Promise<StampPathPoint[][]> {
  await waitForUiReady();

  return new Promise((resolve, reject) => {
    if (pendingStampMask) {
      pendingStampMask.reject(new Error("Stamp mask request superseded"));
      pendingStampMask = null;
    }

    const timer = setTimeout(() => {
      if (pendingStampMask) {
        pendingStampMask = null;
        reject(new Error("Stamp mask timed out"));
      }
    }, STAMP_MASK_TIMEOUT_MS);

    pendingStampMask = {
      resolve: (paths) => {
        clearTimeout(timer);
        pendingStampMask = null;
        resolve(paths);
      },
      reject: (err) => {
        clearTimeout(timer);
        pendingStampMask = null;
        reject(err);
      },
    };

    figma.ui.postMessage({
      type: MESSAGE_TYPES.PROCESS_STAMP_MASK,
      imageBytes: args.imageBytes ? Array.from(args.imageBytes) : undefined,
      svgText: args.svgText,
      nodeWidth: args.nodeWidth,
      nodeHeight: args.nodeHeight,
      padding: args.padding,
    });
  });
}

/** Legacy square white matte — used when silhouette extraction fails. */
function placeSquareStamp(
  name: string,
  emojiNode: SceneNode,
  emojiBox: number,
  nodeWidth: number,
  nodeHeight: number,
  padding: number,
  anchor: Vector
): SceneNode {
  const stampW = emojiBox + padding * 2;
  const stampH = emojiBox + padding * 2;
  const cornerRadius = Math.round(stampW * 0.18);

  const frame = figma.createFrame();
  frame.name = `:${name}:`;
  frame.resize(stampW, stampH);
  frame.fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
  frame.strokes = [{ type: "SOLID", color: { r: 0.88, g: 0.88, b: 0.9 } }];
  frame.strokeWeight = 1.5;
  frame.cornerRadius = cornerRadius;
  frame.clipsContent = true;
  frame.effects = [stampDropShadow()];

  emojiNode.name = "emoji";
  if ("resize" in emojiNode) {
    (emojiNode as SceneNode & LayoutMixin).resize(nodeWidth, nodeHeight);
  }
  emojiNode.x = padding + (emojiBox - nodeWidth) / 2;
  emojiNode.y = padding + (emojiBox - nodeHeight) / 2;
  frame.appendChild(emojiNode);
  setScaleConstraints(emojiNode);
  lockProportionalScale(frame);

  placeAtAnchor(frame, stampW, stampH, anchor);
  frame.rotation = randomStampRotation();
  return frame;
}

/** Silhouette matte: white EVENODD vector + emoji node, grouped and tilted. */
function placeShapedStamp(
  name: string,
  emojiNode: SceneNode,
  nodeWidth: number,
  nodeHeight: number,
  paths: StampPathPoint[][],
  anchor: Vector
): SceneNode {
  const bounds = pathBounds(paths);
  if (!bounds) {
    throw new Error("Empty stamp paths");
  }

  const { minX, minY } = bounds;

  const shiftedPaths = paths.map((path) =>
    path.map((p) => ({ x: p.x - minX, y: p.y - minY }))
  );

  const vector = figma.createVector();
  vector.name = "matte";
  vector.vectorPaths = shiftedPaths.map((points) => ({
    windingRule: "EVENODD" as const,
    data: pointsToPathData(points),
  }));
  vector.fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
  vector.strokes = [{ type: "SOLID", color: { r: 0.88, g: 0.88, b: 0.9 } }];
  vector.strokeWeight = 1.5;
  vector.effects = [stampDropShadow()];

  emojiNode.name = "emoji";
  if ("resize" in emojiNode) {
    (emojiNode as SceneNode & LayoutMixin).resize(nodeWidth, nodeHeight);
  }
  emojiNode.x = -minX;
  emojiNode.y = -minY;

  figma.currentPage.appendChild(vector);
  figma.currentPage.appendChild(emojiNode);
  const group = figma.group([vector, emojiNode], figma.currentPage);
  group.name = `:${name}:`;
  setScaleConstraints(vector);
  setScaleConstraints(emojiNode);
  lockProportionalScale(group);

  placeAtAnchor(group, group.width, group.height, anchor);
  group.rotation = randomStampRotation();
  return group;
}

function ensureSvgHasSize(svg: string): string {
  if (/\swidth\s*=/i.test(svg)) return svg;
  return svg.replace(/<svg\b/i, '<svg width="36" height="36"');
}

async function fetchSvgText(svgUrl: string): Promise<string> {
  const res = await fetch(svgUrl);
  if (!res.ok) {
    throw new Error(`Failed to load emoji SVG (${res.status})`);
  }
  return ensureSvgHasSize(await res.text());
}

function createSizedSvgNode(
  name: string,
  svgText: string,
  emojiBox: number
): { node: SceneNode; nodeWidth: number; nodeHeight: number } {
  const node = figma.createNodeFromSvg(svgText);
  node.name = `:${name}:`;
  const { nodeWidth, nodeHeight } = fitInBox(
    Math.max(1, node.width),
    Math.max(1, node.height),
    emojiBox
  );
  node.resize(nodeWidth, nodeHeight);
  lockProportionalScale(node);
  return { node, nodeWidth, nodeHeight };
}

async function placeUnicodeSvgOnCanvas(
  name: string,
  svgUrl: string,
  style: EmojiStyleKey,
  emojiBox: number,
  anchor: Vector
): Promise<SceneNode> {
  const svgText = await fetchSvgText(svgUrl);
  const { node, nodeWidth, nodeHeight } = createSizedSvgNode(
    name,
    svgText,
    emojiBox
  );

  if (style !== "stamp") {
    placeAtAnchor(node, nodeWidth, nodeHeight, anchor);
    if (!node.parent) {
      figma.currentPage.appendChild(node);
    }
    return node;
  }

  const padding = Math.max(4, Math.round(emojiBox * STAMP_PADDING_RATIO));
  try {
    const paths = await requestStampMask({
      svgText,
      nodeWidth,
      nodeHeight,
      padding,
    });
    if (!paths.length) {
      throw new Error("No opaque pixels");
    }
    return placeShapedStamp(name, node, nodeWidth, nodeHeight, paths, anchor);
  } catch {
    return placeSquareStamp(
      name,
      node,
      emojiBox,
      nodeWidth,
      nodeHeight,
      padding,
      anchor
    );
  }
}

function createRasterEmojiNode(
  imageFill: ImagePaint,
  nodeWidth: number,
  nodeHeight: number
): RectangleNode {
  const rect = figma.createRectangle();
  rect.name = "emoji";
  rect.resize(nodeWidth, nodeHeight);
  rect.fills = [imageFill];
  return rect;
}

async function placeEmojiOnCanvas(
  name: string,
  url: string,
  style: EmojiStyleKey,
  anchor: Vector = getPlacementAnchor(),
  format: "svg" | "raster" = "raster"
): Promise<void> {
  const options = await getImportOptions();
  const emojiBox = EMOJI_SIZES[options.size];

  if (format === "svg") {
    const placed = await placeUnicodeSvgOnCanvas(
      name,
      url,
      style,
      emojiBox,
      anchor
    );
    figma.currentPage.selection = [placed];
    return;
  }

  const image = await figma.createImageAsync(url);
  const size = await image.getSizeAsync();
  const srcW = size.width || emojiBox;
  const srcH = size.height || emojiBox;
  const { nodeWidth, nodeHeight } = fitInBox(srcW, srcH, emojiBox);

  const imageFill: ImagePaint = {
    type: "IMAGE",
    scaleMode: "FIT",
    imageHash: image.hash,
  };

  let placed: SceneNode;

  if (style === "stamp") {
    const padding = Math.max(4, Math.round(emojiBox * STAMP_PADDING_RATIO));
    const emojiNode = createRasterEmojiNode(imageFill, nodeWidth, nodeHeight);

    try {
      const imageBytes = await image.getBytesAsync();
      const paths = await requestStampMask({
        imageBytes,
        nodeWidth,
        nodeHeight,
        padding,
      });
      if (!paths.length) {
        throw new Error("No opaque pixels");
      }
      placed = placeShapedStamp(
        name,
        emojiNode,
        nodeWidth,
        nodeHeight,
        paths,
        anchor
      );
    } catch {
      placed = placeSquareStamp(
        name,
        emojiNode,
        emojiBox,
        nodeWidth,
        nodeHeight,
        padding,
        anchor
      );
    }
  } else {
    const rect = createRasterEmojiNode(imageFill, nodeWidth, nodeHeight);
    rect.name = `:${name}:`;
    lockProportionalScale(rect);
    placeAtAnchor(rect, nodeWidth, nodeHeight, anchor);
    placed = rect;
  }

  // Shaped stamps are already on the page via figma.group; square/default may not be.
  if (!placed.parent) {
    figma.currentPage.appendChild(placed);
  }
  figma.currentPage.selection = [placed];
}

async function fetchEmojiOne(
  conn: Connection,
  name: string
): Promise<{ name: string; url: string } | null> {
  const res = await fetch(
    `${API_BASE_URL}/api/emoji/one?name=${encodeURIComponent(name)}`,
    {
      headers: {
        Authorization: `Bearer ${conn.sessionToken}`,
      },
    }
  );

  const data = (await res.json().catch(() => ({}))) as {
    name?: string;
    url?: string;
    error?: string;
    code?: string;
  };

  if (res.status === 404) {
    return null;
  }

  if (!res.ok) {
    if (res.status === 401) {
      await clearConnection();
      throw new Error(MESSAGES.NOT_CONNECTED);
    }
    throw new Error(data.error || `Request failed (${res.status})`);
  }

  if (!data.name || !data.url) {
    return null;
  }

  return { name: data.name, url: data.url };
}

type ResolvedEmoji = {
  name: string;
  url: string;
  format: "svg" | "raster";
};

async function resolveEmojiForImport(
  name: string,
  conn: Connection | null,
  includeUnicode: boolean,
  _style: EmojiStyleKey
): Promise<ResolvedEmoji> {
  if (conn) {
    const custom = await fetchEmojiOne(conn, name);
    if (custom) return { ...custom, format: "raster" };
  }

  if (includeUnicode) {
    const url = unicodeEmojiSvgUrl(name);
    if (url) return { name, url, format: "svg" };
  }

  throw new Error(
    includeUnicode ? MESSAGES.NOT_FOUND(name) : MESSAGES.NOT_FOUND_CUSTOM(name)
  );
}

async function importOneEmoji(
  rawName: string,
  notifyUi: boolean,
  style: EmojiStyleKey = "default",
  anchor: Vector = getPlacementAnchor()
): Promise<void> {
  const name = normalizeEmojiName(rawName);
  if (!name) {
    figma.notify(MESSAGES.ENTER_EMOJI_NAME);
    if (notifyUi) {
      figma.ui.postMessage({
        type: MESSAGE_TYPES.IMPORT_RESULT,
        ok: false,
        message: MESSAGES.ENTER_EMOJI_NAME,
      });
    }
    return;
  }

  const options = await getImportOptions();
  const includeUnicode = options.unicodeEmojis === "include";
  const conn = await getConnection();

  if (!conn && !includeUnicode) {
    figma.notify(MESSAGES.NOT_CONNECTED);
    if (notifyUi) {
      figma.ui.postMessage({
        type: MESSAGE_TYPES.IMPORT_RESULT,
        ok: false,
        message: MESSAGES.NOT_CONNECTED,
      });
    }
    return;
  }

  // Custom-only (or unknown Unicode) without Slack: must connect.
  if (!conn && includeUnicode && !hasUnicodeEmoji(name)) {
    figma.notify(MESSAGES.NOT_CONNECTED);
    if (notifyUi) {
      figma.ui.postMessage({
        type: MESSAGE_TYPES.IMPORT_RESULT,
        ok: false,
        message: MESSAGES.NOT_CONNECTED,
      });
    }
    return;
  }

  figma.notify(MESSAGES.IMPORTING(name));
  try {
    const emoji = await resolveEmojiForImport(
      name,
      conn,
      includeUnicode,
      style
    );
    await placeEmojiOnCanvas(
      emoji.name,
      emoji.url,
      style,
      anchor,
      emoji.format
    );
    figma.notify(MESSAGES.IMPORTED(emoji.name));
    if (notifyUi) {
      figma.ui.postMessage({
        type: MESSAGE_TYPES.IMPORT_RESULT,
        ok: true,
        message: MESSAGES.IMPORTED(emoji.name),
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    figma.notify(MESSAGES.ERROR_PREFIX + message);
    if (notifyUi) {
      figma.ui.postMessage({
        type: MESSAGE_TYPES.IMPORT_RESULT,
        ok: false,
        message,
      });
    }
  }
}

function showPanel(): void {
  pendingImportName = null;
  pendingImportStyle = "default";
  pendingImportAnchor = null;
  autoStartOauth = false;
  closeAfterHiddenConnect = false;
  markUiNotReady();
  figma.showUI(__html__, {
    width: OPTIONS_UI_WIDTH,
    height: OPTIONS_UI_HEIGHT,
    title: "Plugin Options",
  });
}

/** Hidden UI for OAuth (and optional import after connect). */
function showHiddenConnectUi(
  importName?: string,
  style: EmojiStyleKey = "default",
  anchor: Vector = getPlacementAnchor()
): void {
  pendingImportName = importName ?? null;
  pendingImportStyle = style;
  pendingImportAnchor = anchor;
  autoStartOauth = true;
  closeAfterHiddenConnect = true;
  markUiNotReady();
  figma.showUI(__html__, { visible: false });
}

function postAuthError(error: string): void {
  figma.ui.postMessage({ type: MESSAGE_TYPES.AUTH_ERROR, error });
  figma.notify(MESSAGES.ERROR_PREFIX + error);
}

/**
 * Poll OAuth completion on the main thread. Figma suspends UI-iframe timers while
 * the user is in the system browser, which previously broke reconnect.
 */
async function pollOAuthOnMain(
  readKey: string,
  generation: number
): Promise<{ teamId: string; teamName: string; sessionToken: string }> {
  const started = Date.now();

  while (generation === oauthPollGeneration) {
    if (Date.now() - started > OAUTH_POLL_TIMEOUT_MS) {
      throw new Error(MESSAGES.AUTH_TIMEOUT);
    }

    const res = await fetch(
      `${API_BASE_URL}/auth/slack/poll?key=${encodeURIComponent(readKey)}`
    );

    if (generation !== oauthPollGeneration) {
      throw new Error("Connect cancelled");
    }

    if (res.status === 202) {
      await sleep(OAUTH_POLL_INTERVAL_MS);
      continue;
    }

    const data = (await res.json().catch(() => ({}))) as {
      teamId?: string;
      teamName?: string;
      sessionToken?: string;
      error?: string;
    };

    if (!res.ok) {
      throw new Error(data.error || MESSAGES.AUTH_FAILED);
    }
    if (!data.teamId || !data.sessionToken) {
      throw new Error(MESSAGES.AUTH_FAILED);
    }

    return {
      teamId: data.teamId,
      teamName: data.teamName || data.teamId,
      sessionToken: data.sessionToken,
    };
  }

  throw new Error("Connect cancelled");
}

async function finishOAuthSuccess(conn: Connection): Promise<void> {
  await saveConnection(conn);
  figma.notify(MESSAGES.CONNECTED(conn.teamName));
  preloadEmojiCatalog(conn);

  const importName = pendingImportName;
  const importStyle = pendingImportStyle;
  const importAnchor = pendingImportAnchor ?? getPlacementAnchor();
  const shouldClose = closeAfterHiddenConnect;
  pendingImportName = null;
  pendingImportStyle = "default";
  pendingImportAnchor = null;
  autoStartOauth = false;
  closeAfterHiddenConnect = false;

  if (importName) {
    await importOneEmoji(importName, false, importStyle, importAnchor);
  }

  if (shouldClose) {
    figma.closePlugin();
    return;
  }

  postConnectionState(conn);
}

async function runOAuthFlow(authUrl: string, readKey: string): Promise<void> {
  const generation = ++oauthPollGeneration;
  figma.openExternal(authUrl);

  try {
    const conn = await pollOAuthOnMain(readKey, generation);
    if (generation !== oauthPollGeneration) return;
    await finishOAuthSuccess(conn);
  } catch (err) {
    if (generation !== oauthPollGeneration) return;
    const message = err instanceof Error ? err.message : String(err);
    if (closeAfterHiddenConnect) {
      pendingImportName = null;
      pendingImportStyle = "default";
      pendingImportAnchor = null;
      autoStartOauth = false;
      closeAfterHiddenConnect = false;
      figma.closePlugin(MESSAGES.ERROR_PREFIX + message);
      return;
    }
    postAuthError(message);
  }
}

figma.ui.onmessage = async (msg: UiToMainMessage) => {
  if (!msg || !msg.type) return;

  if (msg.type === MESSAGE_TYPES.STAMP_MASK_PATH) {
    pendingStampMask?.resolve(
      Array.isArray(msg.paths) ? msg.paths : []
    );
    return;
  }

  if (msg.type === MESSAGE_TYPES.STAMP_MASK_ERROR) {
    pendingStampMask?.reject(
      new Error(msg.message || "Stamp mask failed")
    );
    return;
  }

  if (msg.type === MESSAGE_TYPES.UI_READY || msg.type === MESSAGE_TYPES.GET_CONNECTION) {
    if (msg.type === MESSAGE_TYPES.UI_READY) {
      markUiReady();
    }
    const conn = await getConnection();
    postConnectionState(conn);
    await postOptionsState();
    if (conn) {
      preloadEmojiCatalog(conn);
    }
    if (autoStartOauth && msg.type === MESSAGE_TYPES.UI_READY) {
      figma.ui.postMessage({ type: MESSAGE_TYPES.START_OAUTH });
    }
    return;
  }

  if (msg.type === MESSAGE_TYPES.SAVE_OPTIONS) {
    const options = normalizeImportOptions({
      size: msg.size,
      unicodeEmojis: msg.unicodeEmojis,
    });
    await saveImportOptions(options);
    await postOptionsState();
    return;
  }

  if (msg.type === MESSAGE_TYPES.RUN_OAUTH) {
    await runOAuthFlow(msg.authUrl, msg.readKey);
    return;
  }

  if (msg.type === MESSAGE_TYPES.DISCONNECT) {
    oauthPollGeneration += 1;
    const conn = await getConnection();
    if (conn) {
      try {
        await fetch(`${API_BASE_URL}/auth/slack/disconnect`, {
          method: "POST",
          headers: { Authorization: `Bearer ${conn.sessionToken}` },
        });
      } catch {
        // Local disconnect should still proceed if the API is unreachable.
      }
    }
    await clearConnection();
    // Custom Only is unavailable offline — force Include.
    const options = await getImportOptions();
    if (options.unicodeEmojis === "custom-only") {
      await saveImportOptions({ ...options, unicodeEmojis: "include" });
    }
    figma.notify(MESSAGES.DISCONNECTED);
    postConnectionState(null);
    await postOptionsState();
    return;
  }

  if (msg.type === MESSAGE_TYPES.IMPORT_ONE) {
    const style = msg.style === "stamp" ? "stamp" : "default";
    await importOneEmoji(msg.name, true, style, getPlacementAnchor());
  }
};

/** Ignore stale autocomplete responses when the user types quickly. */
let suggestionRequestId = 0;

figma.parameters.on("input", async ({ key, query, result }) => {
  if (key !== "name") return;

  const requestId = ++suggestionRequestId;
  const options = await getImportOptions();
  const includeUnicode = options.unicodeEmojis === "include";

  const conn = await getConnection();
  if (!conn) {
    if (includeUnicode) {
      applyEmojiSearchResults(result, [], query, null, true);
      return;
    }
    result.setSuggestions([
      { name: "Connect to Slack…", data: "__connect__" },
    ]);
    return;
  }

  try {
    const cached = await peekEmojiCatalog(conn.teamId);
    if (requestId !== suggestionRequestId) return;

    if (cached) {
      applyEmojiSearchResults(
        result,
        cached,
        query,
        conn.sessionToken,
        includeUnicode
      );

      // Refresh in the background; update only if this keystroke is still current.
      void ensureSearchEmojiCatalog(conn.teamId, conn.sessionToken)
        .then((catalog) => {
          if (requestId !== suggestionRequestId) return;
          applyEmojiSearchResults(
            result,
            catalog,
            query,
            conn.sessionToken,
            includeUnicode
          );
        })
        .catch(() => {
          // Keep cached suggestions on refresh failure.
        });
      return;
    }

    result.setLoadingMessage("Loading emoji…");
    const catalog = await ensureSearchEmojiCatalog(
      conn.teamId,
      conn.sessionToken
    );
    if (requestId !== suggestionRequestId) return;
    applyEmojiSearchResults(
      result,
      catalog,
      query,
      conn.sessionToken,
      includeUnicode
    );
  } catch (err) {
    if (requestId !== suggestionRequestId) return;
    const fallback = await peekEmojiCatalog(conn.teamId);
    if (fallback) {
      applyEmojiSearchResults(
        result,
        fallback,
        query,
        conn.sessionToken,
        includeUnicode
      );
      return;
    }
    if (includeUnicode) {
      applyEmojiSearchResults(result, [], query, null, true);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    result.setError(message || MESSAGES.AUTH_FAILED);
  }
});

figma.on("run", async (event) => {
  const command = event.command || "open";
  // Capture immediately — the Quick Action UI keeps the mouse off the canvas.
  const anchor = getPlacementAnchor();
  pendingImportName = null;
  pendingImportStyle = "default";
  pendingImportAnchor = null;
  autoStartOauth = false;
  closeAfterHiddenConnect = false;

  if (command === "import-emoji" || command === "import-stamp") {
    const style: EmojiStyleKey = command === "import-stamp" ? "stamp" : "default";
    const name =
      event.parameters && typeof event.parameters.name === "string"
        ? event.parameters.name
        : "";

    if (name === "__connect__") {
      figma.notify(MESSAGES.CONNECT_TO_IMPORT);
      showHiddenConnectUi(undefined, style, anchor);
      return;
    }

    const options = await getImportOptions();
    const includeUnicode = options.unicodeEmojis === "include";
    const normalized = normalizeEmojiName(name);
    const conn = await getConnection();

    // Unicode-only import works without Slack when Include is on.
    if (!conn && includeUnicode && normalized && hasUnicodeEmoji(normalized)) {
      markUiNotReady();
      figma.showUI(__html__, { visible: false });
      await importOneEmoji(normalized, false, style, anchor);
      figma.closePlugin();
      return;
    }

    if (!conn) {
      figma.notify(MESSAGES.CONNECT_TO_IMPORT);
      showHiddenConnectUi(normalized || undefined, style, anchor);
      return;
    }

    markUiNotReady();
    figma.showUI(__html__, { visible: false });
    await importOneEmoji(name, false, style, anchor);
    figma.closePlugin();
    return;
  }

  showPanel();
});
