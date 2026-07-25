import {
  API_BASE_URL,
  MESSAGE_TYPES,
  type EmojiSizeKey,
  type UnicodeEmojisMode,
} from "./constants";
import { MESSAGES } from "./messages";
import { extractStampContours } from "./stampMask";

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing #${id}`);
  return el;
}

const connectBtn = $("connect-btn") as HTMLButtonElement;
const disconnectBtn = $("disconnect-btn") as HTMLButtonElement;
const disconnectedEl = $("disconnected");
const connectedEl = $("connected");
const teamNameEl = $("team-name");
const messageEl = $("message");
const sizeButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>("[data-size]")
);
const unicodeButtons = Array.from(
  document.querySelectorAll<HTMLButtonElement>("[data-unicode]")
);
const unicodeCustomOnlyBtn = $("unicode-custom-only") as HTMLButtonElement;

let apiBaseUrl = API_BASE_URL;
let connecting = false;
let slackConnected = false;
let currentSize: EmojiSizeKey = "medium";
let currentUnicode: UnicodeEmojisMode = "include";

function setMessage(text: string, kind: "ok" | "error" | "" = ""): void {
  messageEl.textContent = text;
  messageEl.classList.remove("ok", "error");
  if (kind) messageEl.classList.add(kind);
}

function setConnected(connected: boolean, teamName?: string | null): void {
  slackConnected = connected;
  disconnectedEl.classList.toggle("hidden", connected);
  connectedEl.classList.toggle("hidden", !connected);
  if (connected) {
    teamNameEl.textContent = teamName ? `Connected to ${teamName}` : "Connected";
    connecting = false;
    connectBtn.disabled = false;
  } else if (currentUnicode === "custom-only") {
    // Custom Only requires Slack — fall back to Include when disconnected.
    currentUnicode = "include";
    saveOptions();
  }
  syncOptionsUi();
}

function setConnectingUi(isConnecting: boolean): void {
  connecting = isConnecting;
  connectBtn.disabled = isConnecting;
}

function postToPlugin(pluginMessage: Record<string, unknown>): void {
  parent.postMessage({ pluginMessage }, "*");
}

function saveOptions(): void {
  postToPlugin({
    type: MESSAGE_TYPES.SAVE_OPTIONS,
    size: currentSize,
    unicodeEmojis: currentUnicode,
  });
}

function syncOptionsUi(): void {
  for (const btn of sizeButtons) {
    btn.setAttribute("aria-pressed", String(btn.dataset.size === currentSize));
  }
  for (const btn of unicodeButtons) {
    btn.setAttribute(
      "aria-pressed",
      String(btn.dataset.unicode === currentUnicode)
    );
  }
  unicodeCustomOnlyBtn.disabled = !slackConnected;
  unicodeCustomOnlyBtn.title = slackConnected
    ? ""
    : "Connect Slack to use custom emoji only";
}

async function startOAuth(): Promise<void> {
  if (connecting) return;
  setConnectingUi(true);
  setMessage("Opening Slack…");

  try {
    const res = await fetch(`${apiBaseUrl}/auth/slack/start`, { method: "POST" });
    const data = (await res.json()) as {
      authUrl?: string;
      readKey?: string;
      error?: string;
    };

    if (!res.ok || !data.authUrl || !data.readKey) {
      throw new Error(data.error || MESSAGES.AUTH_FAILED);
    }

    setMessage("Waiting for Slack authorization…");
    // Main thread opens browser + polls (iframe timers are suspended while Figma is in background).
    postToPlugin({
      type: MESSAGE_TYPES.RUN_OAUTH,
      authUrl: data.authUrl,
      readKey: data.readKey,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setMessage(message, "error");
    setConnectingUi(false);
  }
}

for (const btn of sizeButtons) {
  btn.addEventListener("click", () => {
    const size = btn.dataset.size as EmojiSizeKey;
    if (!size || size === currentSize) return;
    currentSize = size;
    syncOptionsUi();
    saveOptions();
  });
}

for (const btn of unicodeButtons) {
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    const mode = btn.dataset.unicode as UnicodeEmojisMode;
    if (!mode || mode === currentUnicode) return;
    if (mode === "custom-only" && !slackConnected) return;
    currentUnicode = mode;
    syncOptionsUi();
    saveOptions();
  });
}

disconnectBtn.addEventListener("click", () => {
  setConnectingUi(false);
  postToPlugin({ type: MESSAGE_TYPES.DISCONNECT });
  setMessage("");
  setConnected(false);
});

connectBtn.addEventListener("click", () => {
  void startOAuth();
});

async function processStampMask(msg: {
  imageBytes?: ArrayBuffer | number[];
  svgText?: string;
  nodeWidth: number;
  nodeHeight: number;
  padding: number;
}): Promise<void> {
  let url: string | null = null;
  try {
    const image = new Image();

    if (typeof msg.svgText === "string" && msg.svgText) {
      // Rasterize SVG in-UI only to extract alpha contours; canvas artwork stays vector.
      let svg = msg.svgText;
      if (!/\swidth\s*=/i.test(svg)) {
        svg = svg.replace(/<svg\b/i, '<svg width="256" height="256"');
      }
      const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
      url = URL.createObjectURL(blob);
    } else if (msg.imageBytes) {
      const bytes = new Uint8Array(msg.imageBytes);
      const blob = new Blob([bytes]);
      url = URL.createObjectURL(blob);
    } else {
      throw new Error("Stamp mask missing image data");
    }

    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Failed to decode emoji image"));
      image.src = url!;
    });

    const rasterSize = Math.max(
      128,
      image.naturalWidth || 256,
      image.naturalHeight || 256
    );
    const canvas = document.createElement("canvas");
    canvas.width = rasterSize;
    canvas.height = rasterSize;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Could not get 2D context from canvas");

    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

    if (url) {
      URL.revokeObjectURL(url);
      url = null;
    }

    const paths = extractStampContours(
      imageData,
      msg.nodeWidth,
      msg.nodeHeight,
      msg.padding
    );

    postToPlugin({
      type: MESSAGE_TYPES.STAMP_MASK_PATH,
      paths,
    });
  } catch (err) {
    if (url) URL.revokeObjectURL(url);
    const message = err instanceof Error ? err.message : String(err);
    postToPlugin({
      type: MESSAGE_TYPES.STAMP_MASK_ERROR,
      message,
    });
  }
}

window.onmessage = (event: MessageEvent) => {
  const msg = event.data && event.data.pluginMessage;
  if (!msg || !msg.type) return;

  if (msg.type === MESSAGE_TYPES.PROCESS_STAMP_MASK) {
    void processStampMask(msg);
    return;
  }

  if (msg.type === MESSAGE_TYPES.CONNECTION_STATE) {
    if (typeof msg.apiBaseUrl === "string" && msg.apiBaseUrl) {
      apiBaseUrl = msg.apiBaseUrl;
    }
    setConnected(!!msg.connected, msg.teamName);
    if (msg.connected) {
      setMessage("");
    }
    return;
  }

  if (msg.type === MESSAGE_TYPES.OPTIONS_STATE) {
    if (msg.size === "small" || msg.size === "medium" || msg.size === "large") {
      currentSize = msg.size;
    }
    if (msg.unicodeEmojis === "include" || msg.unicodeEmojis === "custom-only") {
      currentUnicode =
        msg.unicodeEmojis === "custom-only" && !slackConnected
          ? "include"
          : msg.unicodeEmojis;
    }
    syncOptionsUi();
    return;
  }

  if (msg.type === MESSAGE_TYPES.START_OAUTH) {
    void startOAuth();
    return;
  }

  if (msg.type === MESSAGE_TYPES.AUTH_ERROR) {
    setConnectingUi(false);
    setMessage(msg.error || MESSAGES.AUTH_FAILED, "error");
    return;
  }

  if (msg.type === MESSAGE_TYPES.IMPORT_RESULT) {
    setMessage(msg.message || "", msg.ok ? "ok" : "error");
  }
};

syncOptionsUi();
postToPlugin({ type: MESSAGE_TYPES.UI_READY });
