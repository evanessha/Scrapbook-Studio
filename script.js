
"use strict";

/* ==========================================
   SCRAPBOOK STUDIO — APPLICATION
   ========================================== */

const DB_NAME = "ScrapbookStudioDB";
const DB_VERSION = 1;
const STORE_NAME = "scrapbooks";

const PAGE_WIDTH = 650;
const PAGE_HEIGHT = 850;
const MIN_ITEM_SIZE = 40;
const MEMORY_COLORS = {
  pink: "#f5bfd7",
  lavender: "#e2cdf5",
  mint: "#ccebdc",
  peach: "#f9d7bc",
  blue: "#cde6fa"
};
const MAX_HISTORY = 40;

const IMAGE_SETTINGS = {
  maxWidth: 1600,
  maxHeight: 1600,
  quality: 0.82,
  maxFileSize: 15 * 1024 * 1024,
  maxPixels: 40_000_000,
  preferredFormat: "image/webp"
};

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return "Unknown";
  }

  if (bytes < 1024) return `${bytes} B`;

  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }

  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const $ = (id) => document.getElementById(id);
const compactEditor = matchMedia("(max-width: 768px), (max-width: 900px) and (max-height: 500px)");
const singlePageReader = matchMedia("(max-width: 600px)");
const reducedMotionPreference = matchMedia("(prefers-reduced-motion: reduce)");

const state = {
  db: null,
  projects: [],
  project: null,
  pageIndex: 0,
  selectedId: null,
  tool: "photos",
  photoStyle: "polaroid",
  zoom: 1,
  history: [],
  historyIndex: -1,
  gesture: null,
  pendingDelete: null,
  saveTimer: null,
  saveQueue: Promise.resolve(),
  saveRevision: 0,
  savedRevision: 0,
  pendingSave: null,
  saveConflict: false,
  uploadQueue: Promise.resolve(),
  pendingUploads: 0,
  toastTimer: null,
  activeModal: null
};

const clone = (value) => structuredClone(value);

const uid = () =>
  crypto.randomUUID?.() ||
  `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const dateNow = () => new Date().toISOString();

const clamp = (n, min, max) =>
  Math.max(min, Math.min(max, n));

const escapeHTML = (value) =>
  String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);

function refreshIcons() {
  const namespace = "http://www.w3.org/2000/svg";
  document.querySelectorAll("i[data-lucide]").forEach(placeholder => {
    const name = placeholder.dataset.lucide;
    const icon = document.createElementNS(namespace, "svg");
    icon.setAttribute("class", `lucide lucide-${name}`);
    icon.setAttribute("aria-hidden", "true");
    icon.setAttribute("focusable", "false");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("width", "24");
    icon.setAttribute("height", "24");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "2");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");

    const use = document.createElementNS(namespace, "use");
    use.setAttribute("href", `assets/icons/lucide.svg#${name}`);
    icon.append(use);
    placeholder.replaceWith(icon);
  });
}

function currentPage() {
  return state.project?.pages[state.pageIndex] || null;
}

function notify(message) {
  $("toastMessage").textContent = message;
  $("toast").classList.add("show");

  clearTimeout(state.toastTimer);

  state.toastTimer = setTimeout(() => {
    $("toast").classList.remove("show");
  }, 2800);
}

/* ==========================================
   INDEXEDDB
   ========================================== */

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, {
          keyPath: "id"
        });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function dbRequest(mode, operation) {
  return new Promise((resolve, reject) => {
    const transaction = state.db.transaction(
      STORE_NAME,
      mode
    );

    const store = transaction.objectStore(STORE_NAME);
    const request = operation(store);

    let result;

    request.onsuccess = () => {
      result = request.result;
    };

    transaction.oncomplete = () => resolve(result);
    transaction.onerror = (event) => reject(event.target.error || transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

const getAllProjects = () =>
  dbRequest("readonly", (store) => store.getAll());

const getProject = (id) =>
  dbRequest("readonly", (store) => store.get(id));

const insertProject = (project) =>
  dbRequest("readwrite", (store) => store.add(project));

async function updateStoredProject(snapshot, expectedRevision) {
  let conflict;
  // IndexedDB serializes readwrite transactions on this store across tabs.
  await dbRequest("readwrite", (store) => {
    const lookup = store.get(snapshot.id);
    lookup.addEventListener("success", () => {
      const stored = lookup.result;
      if (!stored) {
        conflict = "deleted";
      } else if (stored.storageRevision !== expectedRevision) {
        conflict = "updated";
      } else {
        store.put(snapshot);
      }
    });
    return lookup;
  });
  if (conflict) throw new SaveConflict(conflict);
}

class SaveConflict extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const removeProject = (id) =>
  dbRequest("readwrite", (store) => store.delete(id));

async function reloadProjects() {
  state.projects = await getAllProjects();
}

/* ==========================================
   PROJECT AND PAGE MODELS
   ========================================== */

function createPage() {
  return {
    id: uid(),
    background: "#FFF9F0",
    items: []
  };
}

function createProject(name, description = "") {
  const now = dateNow();

  return {
    id: uid(),
    name,
    description,
    createdAt: now,
    updatedAt: now,
    pages: [createPage()]
  };
}

function createItem(type, properties = {}, page = currentPage()) {
  return {
    id: uid(),
    type,
    x: 190,
    y: 260,
    width: 220,
    height: 180,
    rotation: 0,
    z: Math.max(0, ...page.items.map(i => i.z || 0)) + 1,
    ...properties
  };
}

/* ==========================================
   NAVIGATION
   ========================================== */

function showView(name) {
  if (name !== "editor") cancelEditorGesture();
  if (name !== "reading") {
    cancelReadingTurn();
    $("readingLeftPage").replaceChildren();
    $("readingRightPage").replaceChildren();
    $("readingMemories").replaceChildren();
    $("readingMemories").hidden = true;
    $("readingMemoryHint").hidden = true;
    $("memoryAnnouncement").textContent = "";
  }
  const views = {
    home: $("homeView"),
    library: $("libraryView"),
    editor: $("editorView"),
    reading: $("readingView")
  };

  Object.entries(views).forEach(([key, element]) => {
    element.hidden = key !== name;
  });

  $("siteFooter").hidden = name === "editor" || name === "reading";

  document.querySelectorAll("[data-view-link]").forEach(link => {
    link.classList.toggle(
      "active",
      link.dataset.viewLink === name
    );
  });

  $("mobileMenuToggle").setAttribute(
    "aria-expanded",
    "false"
  );

  document.querySelector(".nav-links").classList.remove("open");

  window.scrollTo({ top: 0, left: 0, behavior: "instant" });

  if (name === "library") renderLibrary();

  if (name === "editor") {
    renderEditor();
    requestAnimationFrame(fitCanvas);
  }

  refreshIcons();
}

let publicEntry;
let observedEntry;
let navigationQueue = Promise.resolve();

function publicRoute(hash) {
  return hash === "#library" ? "library" : hash === "#features" ? "features" : "home";
}

function showPublicRoute(route) {
  showView(route === "features" ? "home" : route);
  if (route === "features") {
    $("features").scrollIntoView({ behavior: reducedMotionPreference.matches ? "instant" : "smooth" });
  }
}

function currentPublicEntry() {
  return { hash: location.hash, position: history.state?.scrapbookPosition };
}

function samePublicEntry(left, right) {
  return left.hash === right.hash && left.position === right.position;
}

function writePublicEntry(route, position, method) {
  history[method]({ scrapbookPosition: position }, "", `#${route}`);
  observedEntry = publicEntry = currentPublicEntry();
}

function navigate(route, requestedEntry = null) {
  navigationQueue = navigationQueue.then(async () => {
    const stillCurrent = () => !requestedEntry || samePublicEntry(requestedEntry, currentPublicEntry());
    if (requestedEntry && (!stillCurrent() || samePublicEntry(requestedEntry, publicEntry))) return;

    try {
      if (state.project) {
        if (document.activeElement === $("projectTitleInput")) $("projectTitleInput").blur();
        await flushSave();
      }
      if (!stillCurrent()) return;
      if (route === "library") await reloadProjects();
      if (!stillCurrent()) return;
      // Library loading may yield while an edit is in progress.
      if (state.project && state.savedRevision !== state.saveRevision) await flushSave();
      if (!stillCurrent()) return;

      if (state.activeModal) closeModal(state.activeModal.dialog.id, false);
      state.project = null;
      if (requestedEntry) {
        writePublicEntry(route, requestedEntry.position ?? publicEntry.position + 1, "replaceState");
      } else if (publicEntry.hash !== `#${route}` || !samePublicEntry(publicEntry, currentPublicEntry())) {
        writePublicEntry(route, publicEntry.position + 1, "pushState");
      }
      showPublicRoute(route);
    } catch (error) {
      if (requestedEntry && stillCurrent()) {
        const distance = publicEntry.position - requestedEntry.position;
        if (Number.isInteger(distance) && distance !== 0) {
          history.go(distance);
        } else {
          writePublicEntry(publicRoute(publicEntry.hash), publicEntry.position, "replaceState");
        }
      }
      if (state.project && state.activeModal) closeModal(state.activeModal.dialog.id, false);
      if (error instanceof SaveConflict) $("saveConflictCopyBtn").focus();
      else {
        console.error(error);
        if (state.project) $("saveProjectBtn").focus();
      }
    }
  });
  return navigationQueue;
}

function initializePublicNavigation() {
  const sync = () => {
    const entry = currentPublicEntry();
    if (samePublicEntry(entry, observedEntry)) return;
    observedEntry = entry;
    navigate(publicRoute(entry.hash), entry);
  };
  writePublicEntry(publicRoute(location.hash), history.state?.scrapbookPosition ?? 0, "replaceState");
  showPublicRoute(publicRoute(location.hash));
  window.addEventListener("popstate", sync);
  window.addEventListener("hashchange", sync);
}


/* ==========================================
   TWO-PAGE SCRAPBOOK READING
   ========================================== */

// Index of the first page in the current spread.
let readingPageIndex = 0;

// Prevent navigation conflicts.
let isPageFlipping = false;
let readingTurnAnimation = null;

function cancelReadingTurn() {
  const animation = readingTurnAnimation;
  if (!animation) return;

  readingTurnAnimation = null;
  isPageFlipping = false;
  animation.cancel();
  $("readingBook").querySelector(".reading-flip-sheet")?.remove();
  $("readingBook").classList.remove("is-flipping");
}

function readingMotionDuration(token, fallback) {
  return parseFloat(getComputedStyle($("readingView")).getPropertyValue(token)) || fallback;
}

/* Render one scrapbook page inside a frame */
function memoryProperties(item) {
  const title = typeof item.memoryTitle === "string" ? item.memoryTitle.trim().slice(0, 40) : "";
  const message = typeof item.memoryMessage === "string" ? item.memoryMessage.slice(0, 240) : "";
  const colorKey = Object.hasOwn(MEMORY_COLORS, item.memoryColor) ? item.memoryColor : "pink";
  return { title: title || "Secret Memory", message, colorKey, color: MEMORY_COLORS[colorKey] };
}

function populateMemoryCover(cover, memory) {
  const title = document.createElement("strong");
  title.textContent = memory.title;
  const instruction = document.createElement("span");
  instruction.textContent = "Scratch to reveal";
  const decoration = document.createElement("span");
  decoration.setAttribute("aria-hidden", "true");
  decoration.textContent = "✦  ♥  ✦";
  cover.replaceChildren(decoration, title, instruction);
  cover.style.setProperty("--memory-color", memory.color);
}

function paintMemoryCover(ctx, width, height, memory) {
  ctx.fillStyle = memory.color;
  ctx.fillRect(0, 0, width, height);
  ctx.strokeStyle = "#66517c";
  ctx.lineWidth = 3;
  ctx.strokeRect(1.5, 1.5, width - 3, height - 3);
  ctx.fillStyle = "#3c244d";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const size = Math.min(20, height / 5, width / 8);
  ctx.font = `700 ${size}px "Pixelify Sans", sans-serif`;
  ctx.fillText("✦  ♥  ✦", width / 2, height * .26, width - 10);
  ctx.fillText(memory.title, width / 2, height * .51, width - 10);
  ctx.fillText("Scratch to reveal", width / 2, height * .76, width - 10);
}

function setupScratchCard(element, item) {
  const memory = memoryProperties(item);
  if (!memory.message.trim()) return;

  const cover = element.querySelector(".memory-cover");
  const paper = document.createElement("div");
  paper.className = "memory-paper";
  paper.setAttribute("aria-hidden", "true");
  paper.textContent = memory.message;
  const canvas = document.createElement("canvas");
  canvas.className = "memory-scratch";
  canvas.setAttribute("aria-hidden", "true");
  const width = clamp(Number(item.width) || 260, MIN_ITEM_SIZE, PAGE_WIDTH);
  const height = clamp(Number(item.height) || 180, MIN_ITEM_SIZE, PAGE_HEIGHT);
  const density = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.ceil(width * density);
  canvas.height = Math.ceil(height * density);
  const ctx = canvas.getContext("2d");
  element.prepend(paper, canvas);

  const entry = document.createElement("div");
  entry.className = "reading-memory";
  entry.dataset.itemId = item.id;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn btn-outline btn-small";
  const message = document.createElement("p");
  message.id = `memory-message-${item.id}`;
  message.textContent = memory.message;
  button.setAttribute("aria-controls", message.id);
  entry.append(button, message);
  $("readingMemories").appendChild(entry);

  const cells = 24;
  const scratched = new Uint8Array(cells * cells);
  let count = 0;
  let pointer = null;
  let lastPoint;
  let revealed = false;
  const radius = Math.min(width, height) * .13;
  const angle = (item.rotation || 0) * Math.PI / 180;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);

  function endScratch() {
    const captured = pointer;
    pointer = null;
    delete canvas.dataset.scratching;
    if (captured !== null && canvas.hasPointerCapture(captured)) {
      canvas.releasePointerCapture(captured);
    }
  }

  function updateReveal(show, announce = true) {
    endScratch();
    revealed = show;
    canvas.hidden = show || !ctx;
    cover.hidden = show || !!ctx;
    paper.classList.toggle("is-revealed", show);
    message.hidden = !show;
    const label = show ? "Reset Scratch" : "Reveal Memory";
    button.textContent = `${label} · ${memory.title}`;
    button.setAttribute("aria-expanded", String(show));
    if (announce) $("memoryAnnouncement").textContent = show
      ? `${memory.title} revealed.`
      : `${memory.title} covered.`;

    if (!show && ctx) {
      count = 0;
      scratched.fill(0);
      ctx.setTransform(canvas.width / width, 0, 0, canvas.height / height, 0, 0);
      ctx.globalCompositeOperation = "source-over";
      paintMemoryCover(ctx, width, height, memory);
      ctx.globalCompositeOperation = "destination-out";
      ctx.lineCap = "round";
      ctx.lineWidth = radius * 2;
    }
  }

  function scratch(event) {
    const rect = canvas.getBoundingClientRect();
    const page = canvas.closest(".reading-page");
    const scale = page.getBoundingClientRect().width / PAGE_WIDTH;
    if (!scale) return;
    const x = (event.clientX - rect.left - rect.width / 2) / scale;
    const y = (event.clientY - rect.top - rect.height / 2) / scale;
    const point = { x: x * cos + y * sin + width / 2, y: -x * sin + y * cos + height / 2 };
    const start = lastPoint ?? point;
    const dx = point.x - start.x;
    const dy = point.y - start.y;
    const lengthSquared = dx * dx + dy * dy;
    ctx.beginPath();
    if (lengthSquared) {
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(point.x, point.y);
      ctx.stroke();
    } else {
      ctx.arc(point.x, point.y, radius, 0, 2 * Math.PI);
      ctx.fill();
    }
    lastPoint = point;

    // Sample a small grid against the stroke, without reading canvas pixels.
    for (let index = 0; index < scratched.length; index++) {
      if (scratched[index]) continue;
      const cellX = (index % cells + .5) * width / cells - start.x;
      const cellY = (Math.floor(index / cells) + .5) * height / cells - start.y;
      const t = lengthSquared ? clamp((cellX * dx + cellY * dy) / lengthSquared, 0, 1) : 0;
      if ((cellX - t * dx) ** 2 + (cellY - t * dy) ** 2 <= radius ** 2) {
        scratched[index] = 1;
        count++;
      }
    }
    if (count >= scratched.length * .6) updateReveal(true);
  }

  canvas.onpointerdown = event => {
    if (event.button !== 0 || pointer !== null || isPageFlipping) return;
    event.preventDefault();
    event.stopPropagation();
    canvas.setPointerCapture(event.pointerId);
    pointer = event.pointerId;
    canvas.dataset.scratching = String(pointer);
    lastPoint = null;
    scratch(event);
  };
  canvas.onpointermove = event => {
    if (event.pointerId === pointer) scratch(event);
  };
  canvas.ondblclick = event => event.stopPropagation();
  canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = event => {
    if (event.pointerId === pointer) endScratch();
  };
  button.onclick = () => updateReveal(!revealed);
  updateReveal(false, false);
}

function renderBookPage(container, page, interactive = false, retainedCards = new Map()) {
  if (!container) return;

  container.replaceChildren();

  if (!page) {
    container.style.backgroundColor = "#fff9f0";
    return;
  }

  container.style.backgroundColor =
    page.background || "#fff9f0";

  const orderedItems = [...page.items].sort(
    (a, b) => (a.z || 0) - (b.z || 0)
  );

  orderedItems.forEach(item => {
    const retained = retainedCards.get(item.id);
    if (retained) {
      container.appendChild(retained.card);
      $("readingMemories").appendChild(retained.controls);
      return;
    }
    const element = createItemElement(item, false);
    if (interactive && item.type === "memory") {
      setupScratchCard(element, item);
    }

    container.appendChild(element);
  });
}

/* Scale both pages without changing item coordinates */
function fitReadingPage() {
  const frames = document.querySelectorAll(
    ".reading-book-open .reading-page-frame"
  );

  frames.forEach(frame => {
    const page = frame.querySelector(".reading-page");
    if (!page) return;

    const scale = frame.clientWidth / PAGE_WIDTH;

    page.style.transform = `scale(${scale})`;
  });
}

/* Display the current two-page spread */
function renderReadingPage(preserveVisibleMemories = false) {
  if (!state.project) return;

  const pages = state.project.pages;

  const start = singlePageReader.matches ? readingPageIndex : readingPageIndex - readingPageIndex % 2;
  const leftPage = pages[start] || null;
  const rightPage = singlePageReader.matches ? null : pages[start + 1] || null;

  const retainedCards = new Map();
  const focusedControl = document.activeElement;
  if (preserveVisibleMemories) {
    cancelReadingScratch();
    const cards = new Map([...$("readingBook").querySelectorAll(".item-memory")]
      .map(card => [card.dataset.itemId, card]));
    $("readingMemories").querySelectorAll(".reading-memory").forEach(controls => {
      const card = cards.get(controls.dataset.itemId);
      if (card) retainedCards.set(controls.dataset.itemId, { card, controls });
    });
  }
  $("readingMemories").replaceChildren();
  $("memoryAnnouncement").textContent = "";
  renderBookPage($("readingLeftPage"), leftPage, true, retainedCards);
  renderBookPage($("readingRightPage"), rightPage, true, retainedCards);
  $("readingMemories").hidden = !$("readingMemories").childElementCount;
  $("readingMemoryHint").hidden = $("readingMemories").hidden;
  if ($("readingMemories").contains(focusedControl)) focusedControl.focus({ preventScroll: true });

  const firstNumber = start + 1;
  const lastNumber = firstNumber + Number(!!rightPage);

  $("readingPageIndicator").textContent =
    firstNumber === lastNumber
      ? `Page ${firstNumber} of ${pages.length}`
      : `Pages ${firstNumber}–${lastNumber} of ${pages.length}`;

  $("readingPrevBtn").disabled =
    isPageFlipping || start === 0;

  $("readingNextBtn").disabled =
    isPageFlipping ||
    lastNumber >= pages.length;
  const navigationUnit = singlePageReader.matches ? "page" : "spread";
  $("readingPrevBtn").setAttribute("aria-label", `Previous ${navigationUnit}`);
  $("readingNextBtn").setAttribute("aria-label", `Next ${navigationUnit}`);

  if (preserveVisibleMemories && document.activeElement === document.body &&
      (focusedControl.closest(".reading-memory") || focusedControl === $("readingPrevBtn") ||
        focusedControl === $("readingNextBtn"))) {
    const fallback = [$("readingNextBtn"), $("readingPrevBtn")].find(button => !button.disabled);
    (fallback || $("readingTitle")).focus({ preventScroll: true });
  }

  requestAnimationFrame(fitReadingPage);
}

async function flipReadingPage(direction) {
  if (!state.project || isPageFlipping) return;
  if ($("readingBook").querySelector("[data-scratching]")) return;

  const pages = state.project.pages;
  const single = singlePageReader.matches;
  const start = single ? readingPageIndex : readingPageIndex - readingPageIndex % 2;
  const nextIndex = start + direction * (single ? 1 : 2);

  if (nextIndex < 0 || nextIndex >= pages.length) {
    return;
  }

  const trigger = document.activeElement;
  function settleTurn() {
    readingPageIndex = nextIndex;
    isPageFlipping = false;
    renderReadingPage();
    const active = document.activeElement;
    if ((active === document.body || active === trigger) &&
        (trigger === $("readingPrevBtn") || trigger === $("readingNextBtn"))) {
      const nextFocus = trigger.disabled
        ? $(direction > 0 ? "readingPrevBtn" : "readingNextBtn")
        : trigger;
      nextFocus.focus({ preventScroll: true });
    }
  }

  if (reducedMotionPreference.matches) {
    settleTurn();
    return;
  }

  if (single) {
    isPageFlipping = true;
    const animation = $("readingLeftPage").parentElement.animate(
      [{ opacity: 1, transform: "rotateY(0deg)" },
       { opacity: .55, transform: `perspective(650px) rotateY(${direction * -14}deg)` }],
      { duration: readingMotionDuration("--motion-single-turn", 210), easing: "cubic-bezier(.4, 0, .6, 1)" }
    );
    readingTurnAnimation = animation;
    try {
      await animation.finished;
    } catch {
      // A closed reader cancels the animation without changing its page.
    } finally {
      if (readingTurnAnimation === animation) {
        readingTurnAnimation = null;
        settleTurn();
      }
    }
    return;
  }

  const book = $("readingBook");
  const leftFrame = book.querySelector(".reading-left-frame");
  const rightFrame = book.querySelector(".reading-right-frame");

  if (!book || !leftFrame || !rightFrame) return;

  isPageFlipping = true;
  $("readingMemories").hidden = true;
  $("readingMemoryHint").hidden = true;

  const oldIndex = start;
  const oldLeft = pages[oldIndex] || null;
  const oldRight = pages[oldIndex + 1] || null;
  const newLeft = pages[nextIndex] || null;
  const newRight = pages[nextIndex + 1] || null;

  const forward = direction === 1;

  const frontPage = forward ? oldRight : oldLeft;
  const backPage = forward ? newLeft : newRight;

  const frame = forward ? rightFrame : leftFrame;

  const bookRect = book.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();

  const sheet = document.createElement("div");
  sheet.className = "reading-flip-sheet";

  sheet.style.left = `${frameRect.left - bookRect.left}px`;
  sheet.style.top = `${frameRect.top - bookRect.top}px`;
  sheet.style.width = `${frameRect.width}px`;
  sheet.style.height = `${frameRect.height}px`;

  sheet.style.transformOrigin = forward
    ? "left center"
    : "right center";

  const front = document.createElement("div");
  front.className = "reading-flip-face reading-flip-front";

  const back = document.createElement("div");
  back.className = "reading-flip-face reading-flip-back";

  const frontContent = document.createElement("div");
  frontContent.className = "reading-page";

  const backContent = document.createElement("div");
  backContent.className = "reading-page";

  renderBookPage(frontContent, frontPage);
  renderBookPage(backContent, backPage);

  const scale = frameRect.width / PAGE_WIDTH;

  frontContent.style.transform = `scale(${scale})`;
  backContent.style.transform = `scale(${scale})`;

  front.appendChild(frontContent);
  back.appendChild(backContent);

  sheet.appendChild(front);
  sheet.appendChild(back);

  // Prepare the pages visible underneath the turning sheet.
  if (forward) {
    renderBookPage($("readingRightPage"), newRight);
  } else {
    renderBookPage($("readingLeftPage"), newLeft);
  }

  requestAnimationFrame(fitReadingPage);

  book.appendChild(sheet);
  book.classList.add("is-flipping");

  $("readingPrevBtn").disabled = true;
  $("readingNextBtn").disabled = true;

  const endAngle = forward ? -180 : 180;

  const animation = sheet.animate(
    [
      { transform: "rotateY(0deg)" },
      { transform: `rotateY(${endAngle}deg)` }
    ],
    {
      duration: readingMotionDuration("--motion-spread-turn", 550),
      easing: getComputedStyle(book).getPropertyValue("--motion-turn").trim(),
      fill: "forwards"
    }
  );
  readingTurnAnimation = animation;
  try {
    await animation.finished;
  } catch {
    // Closing reading mode removes the temporary sheet immediately.
  } finally {
    if (readingTurnAnimation === animation) {
      readingTurnAnimation = null;
      sheet.remove();
      book.classList.remove("is-flipping");
      settleTurn();
    }
  }
}

let readerReturnFocus;

async function openFlipbookPreview() {
  const project = state.project;
  if (!project || $("editorView").hidden) return;
  const trigger = $("previewBookBtn");

  try {
    await flushSave();
    if (state.project !== project || $("editorView").hidden) return;

    // Open the spread containing the editor's current page.
    readingPageIndex = state.pageIndex;

    readerReturnFocus = trigger;
    $("readingTitle").textContent = project.name;

    showView("reading");
    renderReadingPage();
    $("readingTitle").focus({ preventScroll: true });
  } catch (error) {
    if (!(error instanceof SaveConflict)) {
      console.error("Could not open flipbook:", error);
      notify("Please save your scrapbook before previewing.");
    }
  }
}

/* Return to the editor */
function closeFlipbookPreview() {
  if (!state.project) return;

  // Return to the first page of the viewed spread.
  state.pageIndex = readingPageIndex;

  showView("editor");
  const target = readerReturnFocus?.getClientRects().length && !readerReturnFocus.disabled
    ? readerReturnFocus : $("projectTitleInput");
  target.focus({ preventScroll: true });
  readerReturnFocus = null;
}

function cancelReadingScratch() {
  $("readingBook").querySelectorAll("[data-scratching]").forEach(canvas => {
    canvas.dispatchEvent(new PointerEvent("pointercancel", {
      pointerId: Number(canvas.dataset.scratching)
    }));
  });
}

function setupFlipbookPreview() {
  reducedMotionPreference.addEventListener("change", () => {
    if (reducedMotionPreference.matches) readingTurnAnimation?.finish();
  });
  singlePageReader.addEventListener("change", () => {
    if (!$("readingView").hidden && !isPageFlipping) renderReadingPage(true);
  });
  window.addEventListener("blur", cancelReadingScratch);
  $("previewBookBtn").onclick = openFlipbookPreview;

  $("readingEditBtn").onclick = closeFlipbookPreview;

  $("readingBackBtn").onclick = () => navigate("library");

  $("readingPrevBtn").onclick = () => {
    flipReadingPage(-1);
  };

  $("readingNextBtn").onclick = () => {
    flipReadingPage(1);
  };
}

function setupNavigation() {
  document.querySelectorAll("[data-view-link]").forEach(link => {
    link.addEventListener("click", (event) => {
      event.preventDefault();
      navigate(link.dataset.viewLink);
    });
  });

  $("featuresLink").addEventListener("click", (event) => {
    event.preventDefault();
    navigate("features");
  });

  $("mobileMenuToggle").addEventListener("click", () => {
    const menu = document.querySelector(".nav-links");
    const open = menu.classList.toggle("open");

    $("mobileMenuToggle").setAttribute(
      "aria-expanded",
      String(open)
    );
  });

  $("heroLibraryBtn").onclick = () => navigate("library");

  $("editorBackBtn").onclick = () => navigate("library");

  [
    "navCreateBtn",
    "heroCreateBtn",
    "howCreateBtn",
    "ctaCreateBtn",
    "libraryCreateBtn",
    "emptyCreateBtn"
  ].forEach(id => {
    $(id).addEventListener("click", openCreateModal);
  });
}

/* ==========================================
   MODALS
   ========================================== */

function openModal(id, initialFocusId, trigger) {
  clearTimeout(state.toastTimer);
  $("toast").classList.remove("show");
  const dialog = $(id);
  const background = ["siteHeader", "mainContent", "siteFooter"]
    .map($)
    .filter(element => !element.inert);
  state.activeModal = { dialog, trigger, background };
  dialog.inert = false;
  dialog.hidden = false;
  document.body.classList.add("modal-open");
  background.forEach(element => { element.inert = true; });
  $(initialFocusId).focus();
}

function closeModal(id, restoreFocus = true) {
  const modal = state.activeModal;
  if (modal?.dialog.id !== id) return;

  state.activeModal = null;
  modal.dialog.inert = true;
  modal.dialog.hidden = true;
  modal.background.forEach(element => { element.inert = false; });
  document.body.classList.remove("modal-open");
  if (id === "confirmModal") state.pendingDelete = null;
  if (restoreFocus) modal.trigger.focus();
}

function openCreateModal(event) {
  if (state.activeModal) return;
  $("createScrapbookForm").reset();
  $("scrapbookName").setCustomValidity("");
  openModal("createModal", "scrapbookName", event.currentTarget);
}

function setupModals() {
  $("scrapbookName").addEventListener("input", event => {
    event.target.setCustomValidity("");
  });
  $("closeCreateModalBtn").onclick = () =>
    closeModal("createModal");

  $("createScrapbookForm").addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();
      const modal = state.activeModal;
      if (modal?.dialog.id !== "createModal" || modal.submitting) return;

      const name = $("scrapbookName").value.trim();
      const description =
        $("scrapbookDescription").value.trim();

      if (!name) {
        const input = $("scrapbookName");
        input.setCustomValidity("Enter a name for your scrapbook.");
        input.reportValidity();
        return;
      }

      modal.submitting = true;
      try {
        await flushSave();
        if (state.activeModal !== modal) return;

        const project = createProject(name, description);
        await insertProject(project);
        await reloadProjects();

        if (state.activeModal === modal) {
          closeModal("createModal", false);
          openProject(project.id);
          $("projectTitleInput").focus();
        }
        notify("Your scrapbook is ready. Add a photo, a note, or a sticker.");
      } catch (error) {
        if (error instanceof SaveConflict) {
          closeModal("createModal");
          return;
        }
        console.error(error);
        notify("Couldn’t create your scrapbook. Check that this browser allows site storage, then try again.");
      } finally {
        modal.submitting = false;
      }
    }
  );

  $("confirmCancelBtn").onclick = () =>
    closeModal("confirmModal");

  $("confirmDeleteBtn").onclick = async () => {
    if (state.activeModal?.dialog.id !== "confirmModal") return;
    const action = state.pendingDelete;
    const trigger = state.activeModal.trigger;
    closeModal("confirmModal");

    if (action) await action();
    const active = document.activeElement;
    if (state.activeModal || (active !== document.body && active !== trigger)) return;

    if (!$("libraryView").hidden && !trigger.isConnected) {
      $("libraryCreateBtn").focus();
    } else if (!$("editorView").hidden && trigger.disabled) {
      $("addPageBtn").focus();
    }
  };

  ["createModal", "confirmModal", "memoryModal"].forEach(id => {
    $(id).addEventListener("mousedown", (event) => {
      if (event.target !== $(id)) return;
      event.preventDefault();
      closeModal(id);
    });
  });

  document.addEventListener("keydown", (event) => {
    const dialog = state.activeModal?.dialog;
    if (event.key === "Escape") {
      if (dialog) {
        event.preventDefault();
        closeModal(dialog.id);
      } else if (!$("editorView").hidden && compactEditor.matches &&
                 !$("editorOptions").hidden && $("editorOptions").contains(document.activeElement)) {
        event.preventDefault();
        closeToolOptions(true);
      } else {
        selectItem(null);
      }
      return;
    }

    if (event.key !== "Tab" || !dialog) return;
    const controls = [...dialog.querySelectorAll("button, input, textarea, select")]
      .filter(control => !control.disabled && control.getClientRects().length);
    const first = controls[0];
    const last = controls.at(-1);
    const active = document.activeElement;

    if (!dialog.contains(active) || active === (event.shiftKey ? first : last)) {
      event.preventDefault();
      (event.shiftKey ? last : first)?.focus();
    }
  });
}

function askConfirmation(title, message, action, trigger) {
  if (state.activeModal) return;
  $("confirmModalTitle").textContent = title;
  $("confirmModalMessage").textContent = message;
  state.pendingDelete = action;
  openModal("confirmModal", "confirmCancelBtn", trigger);
}

/* ==========================================
   SCRAPBOOK LIBRARY
   ========================================== */

function formatDate(value) {
  return new Date(value).toLocaleDateString("en-MY", {
    day: "numeric",
    month: "short",
    year: "numeric"
  });
}

function renderLibrary() {
  const grid = $("scrapbookGrid");
  grid.replaceChildren();

  const projects = [...state.projects];
  const sort = $("sortSelect").value;

  projects.sort((a, b) => {
    if (sort === "name") {
      return a.name.localeCompare(b.name);
    }

    const difference =
      new Date(b.updatedAt) - new Date(a.updatedAt);

    return sort === "oldest" ? -difference : difference;
  });

  $("scrapbookCount").textContent =
    `${projects.length} scrapbook${projects.length === 1 ? "" : "s"}`;

  $("libraryEmpty").hidden = projects.length > 0;
  grid.hidden = projects.length === 0;

  const template = $("scrapbookCardTemplate");

  projects.forEach(project => {
    const card = template.content.firstElementChild.cloneNode(true);

    card.querySelector(".cover-title").textContent =
      project.name;

    card.querySelector(".card-title").textContent =
      project.name;

    card.querySelector(".card-date").textContent =
      `Updated ${formatDate(project.updatedAt)}`;

    card.querySelector(".card-page-count").textContent =
      `${project.pages.length} page${project.pages.length === 1 ? "" : "s"}`;

    const openButton = card.querySelector(".card-open-btn");
    openButton.setAttribute("aria-label", `Open ${project.name}`);
    openButton.onclick = async () => {
      try {
        const stored = await getProject(project.id);
        if ($("libraryView").hidden || !openButton.isConnected || state.activeModal) return;
        if (!stored) {
          await reloadProjects();
          if ($("libraryView").hidden) return;
          renderLibrary();
          $("libraryCreateBtn").focus();
          notify("This scrapbook is no longer in this browser.");
          return;
        }
        rememberSavedProject(stored);
        openProject(project.id);
      } catch (error) {
        console.error(error);
        notify("Couldn’t open this scrapbook. Try again from My Scrapbooks.");
      }
    };

    const deleteButton = card.querySelector(".card-delete-btn");
    deleteButton.setAttribute("aria-label", `Delete ${project.name}`);
    deleteButton.onclick = (event) => {
      askConfirmation(
        "Delete this scrapbook?",
        `“${project.name}” and all its pages will be removed from this browser. This can’t be undone.`,
        async () => {
          try {
            await removeProject(project.id);
            await reloadProjects();
            renderLibrary();
            notify("Scrapbook deleted.");
          } catch (error) {
            console.error(error);
            notify("Couldn’t delete this scrapbook. Try again from My Scrapbooks.");
          }
        },
        event.currentTarget
      );
    };

    grid.appendChild(card);
  });

  refreshIcons();
}

function openProject(id) {
  if (state.saveConflict) return;
  const project = state.projects.find(p => p.id === id);

  if (!project) {
    notify("Scrapbook not found.");
    return;
  }

  state.project = clone(project);
  state.savedRevision = state.saveRevision;
  setSaveStatus("All changes saved");
  state.pageIndex = 0;
  state.selectedId = null;
  state.history = [];
  state.historyIndex = -1;

  resetHistory();
  if (compactEditor.matches) closeToolOptions();
  showView("editor");
}

/* ==========================================
   SAVE MANAGEMENT
   ========================================== */

function setSaveStatus(message) {
  const element = $("saveStatus");
  if (element.textContent === message) return;
  element.textContent = message;
  element.dataset.state = message === "All changes saved" ? "saved"
    : message === "Save failed" || state.saveConflict ? "error" : "saving";
}

function scheduleSave() {
  if (!state.project) return;

  state.project.updatedAt = dateNow();
  state.saveRevision++;
  syncUnloadProtection();

  if (state.saveConflict) return;
  setSaveStatus("Saving...");

  clearTimeout(state.saveTimer);

  state.saveTimer = setTimeout(() => {
    state.saveTimer = null;
    saveProject().catch(error => {
      if (!(error instanceof SaveConflict)) console.error(error);
    });
  }, 650);
}


async function saveProject() {
  const project = state.project;
  const revision = state.saveRevision;
  if (!project || state.savedRevision === revision) return;
  if (state.saveConflict) throw new SaveConflict(state.saveConflict);
  if (state.pendingSave?.id === project.id && state.pendingSave.revision === revision) {
    return state.pendingSave.promise;
  }

  const snapshot = saveSnapshot(project);
  snapshot.storageRevision = uid();

  const operation = async () => {
    if (state.project === project && state.saveConflict) {
      throw new SaveConflict(state.saveConflict);
    }
    try {
      // A prior queued save may have committed since this snapshot was taken.
      const expectedRevision = project.storageRevision;
      await updateStoredProject(snapshot, expectedRevision);
      project.storageRevision = snapshot.storageRevision;
      rememberSavedProject(snapshot);
      if (state.project === project) {
        state.savedRevision = revision;
        if (revision === state.saveRevision) {
          syncUnloadProtection();
          setSaveStatus("All changes saved");
        }
      }
    } catch (error) {
      if (state.project === project) reportSaveError(error);
      throw error;
    }
  };

  const pending = state.saveQueue.then(operation);
  const save = { id: project.id, revision, promise: pending };
  state.pendingSave = save;
  state.saveQueue = pending.catch(() => {});

  try {
    return await pending;
  } finally {
    if (state.pendingSave === save) state.pendingSave = null;
  }
}

function saveSnapshot(project) {
  const snapshot = clone(project);
  // A queued save can outlive the start of the next pointer gesture.
  // Save its starting geometry until that new gesture commits a revision.
  if (state.gesture) {
    const original = state.gesture.original;
    const item = snapshot.pages[state.pageIndex]?.items.find(entry => entry.id === original.id);
    if (item) Object.assign(item, original);
  }
  return snapshot;
}

function rememberSavedProject(snapshot) {
  const index = state.projects.findIndex(project => project.id === snapshot.id);
  if (index >= 0) state.projects[index] = snapshot;
  else state.projects.push(snapshot);
}

function warnBeforeLeavingWithChanges(event) {
  event.preventDefault();
  event.returnValue = true;
}

function syncUnloadProtection() {
  const title = $("projectTitleInput").value.trim();
  const dirty = state.project && (state.savedRevision !== state.saveRevision ||
    (!$("editorView").hidden && title && title !== state.project.name));
  if (dirty) window.addEventListener("beforeunload", warnBeforeLeavingWithChanges);
  else window.removeEventListener("beforeunload", warnBeforeLeavingWithChanges);
}

function reportSaveError(error, savingCopy = false) {
  if (error instanceof SaveConflict) {
    state.saveConflict = error.reason;
    $("saveConflictText").textContent = error.reason === "deleted"
      ? "This scrapbook was deleted in another window. Save a copy to keep your unsaved changes."
      : "This scrapbook changed in another window. Save a copy to keep your unsaved changes.";
    $("saveConflictNotice").hidden = false;
    setSaveStatus("Changes not saved");
    return;
  }
  console.error("IndexedDB save failed:", error);
  setSaveStatus("Save failed");
  const retry = savingCopy ? "Save as Copy" : "Save";
  notify(error?.name === "QuotaExceededError"
    ? `Browser storage is full. Remove an unneeded photo or page, then select ${retry} to try again.`
    : `Changes couldn’t be saved. Keep this page open and select ${retry} to try again.`);
}

async function saveConflictCopy() {
  const button = $("saveConflictCopyBtn");
  if (!state.saveConflict || button.disabled) return;
  const project = state.project;
  const revision = state.saveRevision;
  const now = dateNow();
  const copy = {
    ...saveSnapshot(project),
    id: uid(),
    createdAt: now,
    updatedAt: now,
    storageRevision: uid()
  };
  button.disabled = true;
  try {
    await insertProject(copy);
    Object.assign(project, { id: copy.id, createdAt: now, storageRevision: copy.storageRevision });
    rememberSavedProject(copy);
    state.savedRevision = revision;
    state.saveConflict = false;
    $("saveConflictNotice").hidden = true;
    $("saveProjectBtn").focus();
    if (state.saveRevision === revision) {
      syncUnloadProtection();
      setSaveStatus("All changes saved");
    } else {
      scheduleSave();
    }
    notify("Your copy was saved as a new scrapbook.");
  } catch (error) {
    reportSaveError(error, true);
  } finally {
    button.disabled = false;
  }
}


async function flushSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = null;

  let saved = false;
  while (state.project && state.savedRevision !== state.saveRevision) {
    await saveProject();
    saved = true;
  }
  return saved;
}

async function saveFromEditor() {
  try {
    const saved = await flushSave();
    notify(saved ? "Scrapbook saved in this browser." : "No unsaved changes.");
  } catch (error) {
    if (!(error instanceof SaveConflict)) console.error(error);
  }
}

/* ==========================================
   UNDO / REDO HISTORY
   ========================================== */

function historySnapshot() {
  return clone({
    pages: state.project.pages,
    pageIndex: state.pageIndex,
    name: state.project.name
  });
}

function resetHistory() {
  state.history = [historySnapshot()];
  state.historyIndex = 0;
  updateHistoryButtons();
}

function recordHistory() {
  if (!state.project) return;

  const snapshot = historySnapshot();

  state.history = state.history.slice(
    0,
    state.historyIndex + 1
  );

  state.history.push(snapshot);

  if (state.history.length > MAX_HISTORY) {
    state.history.shift();
  }

  state.historyIndex = state.history.length - 1;

  updateHistoryButtons();
  scheduleSave();
}

function restoreHistory(snapshot) {
  state.project.pages = clone(snapshot.pages);
  state.project.name = snapshot.name;
  state.pageIndex = snapshot.pageIndex;
  state.selectedId = null;

  renderEditor();
  scheduleSave();
}

function undo() {
  if (state.historyIndex <= 0) return;

  state.historyIndex--;
  restoreHistory(state.history[state.historyIndex]);
  updateHistoryButtons();
}

function redo() {
  if (state.historyIndex >= state.history.length - 1) {
    return;
  }

  state.historyIndex++;
  restoreHistory(state.history[state.historyIndex]);
  updateHistoryButtons();
}

function updateHistoryButtons() {
  $("undoBtn").disabled = state.historyIndex <= 0;

  $("redoBtn").disabled =
    state.historyIndex >= state.history.length - 1;
}

/* ==========================================
   EDITOR RENDERING
   ========================================== */

function renderEditor() {
  if (!state.project) return;

  $("projectTitleInput").value = state.project.name;

  const page = currentPage();
  const canvas = $("scrapbookCanvas");

  canvas.style.backgroundColor = page.background;

  canvas.querySelectorAll(".canvas-item").forEach(
    element => element.remove()
  );

  const orderedItems = [...page.items].sort(
    (a, b) => a.z - b.z
  );

  orderedItems.forEach(item => {
    canvas.appendChild(createItemElement(item));
  });

  $("canvasPlaceholder").hidden = page.items.length > 0;

  $("pageIndicator").textContent =
    `Editing Page ${state.pageIndex + 1} of ${state.project.pages.length}`;

  $("prevPageBtn").disabled = state.pageIndex === 0;

  $("nextPageBtn").disabled =
    state.pageIndex === state.project.pages.length - 1;

  $("deletePageBtn").disabled =
    state.project.pages.length === 1;

  $("customPaperColor").value = page.background;

  document.querySelectorAll(".paper-option").forEach(btn => {
    btn.classList.toggle(
      "active",
      btn.dataset.paper.toLowerCase() ===
      page.background.toLowerCase()
    );
  });

  renderLayers();
  updateZoom();
  updateHistoryButtons();
  refreshIcons();
}

function createItemElement(item, editable = true) {
  const element = document.createElement("div");

  element.className = `canvas-item item-${item.type}`;
  element.dataset.itemId = item.id;

  if (item.type === "memory") {
    const cover = document.createElement("div");
    cover.className = "memory-cover";
    populateMemoryCover(cover, memoryProperties(item));
    element.appendChild(cover);
  }

  if (item.type === "photo") {
    element.classList.add(
      `photo-${item.style || "polaroid"}`
    );

    const image = document.createElement("img");
    image.src = item.src;
    image.alt = "Scrapbook photo";
    image.draggable = false;
    element.appendChild(image);
  }

  if (item.type === "text") {
    element.textContent = item.text;
    element.style.color = item.color || "#795D58";
    element.style.fontFamily = fontFamily(item.font);
    element.style.fontSize = `${item.fontSize || 28}px`;
  }

  if (item.type === "sticker") {
    if (item.src){
      const image = document.createElement("img");

      image.src = item.src;
      image.alt = item.sticker || "Sticker";
      image.draggable = false;

      image.style.width = "100%";
      image.style.height = "100%";
      image.style.objectFit = "contain";
      image.style.pointerEvents = "none";

      image.onerror = () => {
        console.error("Sticker image failed to load:", item.src);
      };

      element.appendChild(image);
    } else {
      element.textContent = item.sticker;
      element.style.fontSize = `${Math.min(item.width, item.height) * 0.75}px`;
    }
  }

  applyItemStyle(element, item);
  if (!editable) return element;

  const handle = document.createElement("span");
  handle.className = "resize-handle";
  handle.setAttribute("aria-label", "Resize item");
  element.appendChild(handle);

  if (item.type === "photo" || item.type === "sticker" || item.type === "text" || item.type === "memory"){
    const rotateHandle = document.createElement("span");

    rotateHandle.className = "rotate-handle";
    rotateHandle.setAttribute("aria-label", "Drag-to-rotate");
    rotateHandle.textContext = "↻";

    element.appendChild(rotateHandle);
  }

  element.addEventListener("pointerdown", (event) => {
    startGesture(event, item.id);
  });
  element.addEventListener("lostpointercapture", endGesture);

  if (item.type === "text") {
    element.addEventListener("dblclick", () => editItemText(item.id));
  }

  return element;
}

function fontFamily(name) {
  return {
    serif: '"Playfair Display", Georgia, serif',
    sans: '"DM Sans", Arial, sans-serif',
    mono: '"DM Mono", monospace',
    handwriting: '"Comic Sans MS", cursive'
  }[name] || '"Playfair Display", Georgia, serif';
}

function applyItemStyle(element, item) {
  element.style.left = `${item.x}px`;
  element.style.top = `${item.y}px`;
  element.style.width = `${item.width}px`;
  element.style.height = `${item.height}px`;
  element.style.zIndex = item.z;
  element.style.transform =
    `rotate(${item.rotation || 0}deg)`;

  if (item.type === "sticker") {
    element.style.fontSize =
      `${Math.min(item.width, item.height) * 0.75}px`;
  }
}

function findItem(id) {
  return currentPage()?.items.find(item => item.id === id);
}

function selectItem(id) {
  const item = id ? findItem(id) : null;
  state.selectedId = item?.id ?? null;

  document.querySelectorAll(".canvas-item").forEach(el => {
    el.classList.toggle(
      "selected",
      el.dataset.itemId === state.selectedId
    );
  });

  $("selectionToolbar").hidden = !state.selectedId;
  $("selectedItemControls").hidden = !item;
  $("editSelectedTextBtn").hidden = item?.type !== "text";
  $("editMemoryBtn").hidden = item?.type !== "memory";
  $("mobileLayerActions").hidden = !item;
  if (!item) $("itemSizeDetails").open = false;
  syncItemSize(item);

  // Synchronize text size with selected text
  if (item?.type === "text") {
    const size = item.fontSize || 28;

    $("fontSizeSlider").value = size;
    $("fontSizeInput").value = size;
  }


  document.querySelectorAll(".layer-item").forEach(el => {
    const selected = el.dataset.itemId === state.selectedId;
    el.classList.toggle("active", selected);
    el.setAttribute("aria-pressed", String(selected));
  });
}

function editItemText(id) {
  const item = findItem(id);
  if (item?.type !== "text") return;

  const text = prompt("Edit your text:", item.text);
  if (text === null || text === item.text) return;

  item.text = text;
  recordHistory();
  renderEditor();
}

function syncItemSize(item) {
  if (!item) return;
  $("itemWidth").value = item.width.toFixed(2);
  $("itemHeight").value = item.height.toFixed(2);
}

function resizeItem(item, original, width, height) {
  const angle = (original.rotation || 0) * Math.PI / 180;
  const widthChange = width - original.width;
  const heightChange = height - original.height;
  const centerX = original.x + original.width / 2 +
    (widthChange * Math.cos(angle) - heightChange * Math.sin(angle)) / 2;
  const centerY = original.y + original.height / 2 +
    (widthChange * Math.sin(angle) + heightChange * Math.cos(angle)) / 2;

  // Anchor the opposite corner and keep the item box on the page.
  item.width = Math.min(width, PAGE_WIDTH);
  item.height = Math.min(height, PAGE_HEIGHT);
  item.x = clamp(centerX - item.width / 2, 0, PAGE_WIDTH - item.width);
  item.y = clamp(centerY - item.height / 2, 0, PAGE_HEIGHT - item.height);
}

function applySelectedItemSize(event) {
  event.preventDefault();
  const item = findItem(state.selectedId);
  if (!item || !event.currentTarget.reportValidity()) return;

  // Preserve pointer precision on an axis the user left unchanged.
  const enteredWidth = $("itemWidth").valueAsNumber;
  const enteredHeight = $("itemHeight").valueAsNumber;
  const width = enteredWidth === Number(item.width.toFixed(2)) ? item.width : enteredWidth;
  const height = enteredHeight === Number(item.height.toFixed(2)) ? item.height : enteredHeight;
  if (width === item.width && height === item.height) return;

  resizeItem(item, item, width, height);
  updateItemGeometry(item);
  syncItemSize(item);
  recordHistory();
}

function addItem(item) {
  currentPage().items.push(item);
  state.selectedId = item.id;

  recordHistory();
  renderEditor();
}

/* ==========================================
   POINTER DRAGGING AND RESIZING
   ========================================== */


function startGesture(event, id) {
  if (event.button !== 0 || state.gesture) return;

  const item = findItem(id);
  if (!item) return;

  event.preventDefault();
  event.stopPropagation();

  selectItem(id);

  const element = event.currentTarget;
  const resizing = event.target.classList.contains(
    "resize-handle"
  );

  const rotating = event.target.classList.contains(
  "rotate-handle"
  );

  const rect = $("scrapbookCanvas").getBoundingClientRect();

  const centerX =
    rect.left + (item.x + item.width / 2) * state.zoom;

  const centerY =
    rect.top + (item.y + item.height / 2) * state.zoom;

  const startAngle = Math.atan2(
    event.clientY - centerY,
    event.clientX - centerX
  );

  state.gesture = {
    id,
    mode: rotating ? "rotate" : resizing ? "resize" : "drag",
    pointerId: event.pointerId,
    element,
    zoom: state.zoom,
    startX: event.clientX,
    startY: event.clientY,
    startAngle,
    centerX,
    centerY,
    original: clone(item),
    changed: false
  };

  element.setPointerCapture(event.pointerId);
}


function moveGesture(event) {
  const gesture = state.gesture;

  if (!gesture || gesture.pointerId !== event.pointerId) {
    return;
  }

  const item = findItem(gesture.id);
  if (!item) return;

  const dx = (event.clientX - gesture.startX) / gesture.zoom;
  const dy = (event.clientY - gesture.startY) / gesture.zoom;

  if (gesture.mode === "rotate") {
    const currentAngle = Math.atan2(
      event.clientY - gesture.centerY,
      event.clientX - gesture.centerX
    );

    const angleDifference = 
      (currentAngle - gesture.startAngle) * 180 /Math.PI;

    item.rotation = 
      (gesture.original.rotation || 0) + angleDifference;

  } else if (gesture.mode === "drag") {
    item.x = clamp(
      gesture.original.x + dx,
      0,
      PAGE_WIDTH - item.width
    );

    item.y = clamp(
      gesture.original.y + dy,
      0,
      PAGE_HEIGHT - item.height
    );

  } else {
    const angle =
      (gesture.original.rotation || 0) * Math.PI / 180;

    const localDx =
      dx * Math.cos(angle) + dy * Math.sin(angle);

    const localDy =
      -dx * Math.sin(angle) + dy * Math.cos(angle);

    const original = gesture.original;

    const nextWidth = Math.max(
      MIN_ITEM_SIZE,
      original.width + localDx
    );

    const nextHeight = Math.max(
      MIN_ITEM_SIZE,
      original.height + localDy
    );

    resizeItem(item, original, nextWidth, nextHeight);
  }

  gesture.changed =
    Math.abs(item.x - gesture.original.x) > 0.1 ||
    Math.abs(item.y - gesture.original.y) > 0.1 ||
    Math.abs(item.width - gesture.original.width) > 0.1 ||
    Math.abs(item.height - gesture.original.height) > 0.1 ||
    Math.abs(
      (item.rotation || 0) - (gesture.original.rotation || 0)
    ) > 0.1;

  applyItemStyle(gesture.element, item);
}

function endGesture(event) {
  const gesture = state.gesture;

  if (!gesture || gesture.pointerId !== event.pointerId) {
    return;
  }

  if (event.type !== "pointerup") {
    cancelEditorGesture();
    return;
  }
  state.gesture = null;

  if (gesture.changed) {
    recordHistory();
    syncItemSize(findItem(state.selectedId));
  }
}

function cancelEditorGesture() {
  const gesture = state.gesture;
  if (!gesture) return;

  state.gesture = null;
  if (gesture.element.hasPointerCapture(gesture.pointerId)) {
    gesture.element.releasePointerCapture(gesture.pointerId);
  }
  const item = findItem(gesture.id);
  if (item) {
    Object.assign(item, gesture.original);
    renderEditor();
  }
}

function setupCanvasGestures() {
  const canvas = $("scrapbookCanvas");

  canvas.addEventListener("pointermove", moveGesture);
  canvas.addEventListener("pointerup", endGesture);
  canvas.addEventListener("pointercancel", endGesture);
  window.addEventListener("blur", cancelEditorGesture);

  canvas.addEventListener("pointerdown", (event) => {
    if (
      event.target === canvas ||
      event.target.closest(".canvas-placeholder")
    ) {
      selectItem(null);
    }
  });
}

async function readImage(file) {
  const allowedTypes = [
    "image/jpeg",
    "image/png",
    "image/webp"
  ];

  if (!allowedTypes.includes(file.type)) {
    throw new Error(
      "Unsupported image format. Use JPG, PNG, or WebP."
    );
  }

  if (file.size > IMAGE_SETTINGS.maxFileSize) {
    throw new Error(
      "This photo is too large. Maximum size is 15 MB."
    );
  }

  const image = await createImageBitmap(file, {
    imageOrientation: "from-image"
  });

  try {
    const originalWidth = image.width;
    const originalHeight = image.height;

    if (
      originalWidth * originalHeight >
      IMAGE_SETTINGS.maxPixels
    ) {
      throw new Error(
        "This image has too many pixels to process safely."
      );
    }

    const scale = Math.min(
      1,
      IMAGE_SETTINGS.maxWidth / originalWidth,
      IMAGE_SETTINGS.maxHeight / originalHeight
    );

    const width = Math.max(
      1,
      Math.round(originalWidth * scale)
    );

    const height = Math.max(
      1,
      Math.round(originalHeight * scale)
    );

    const canvas = document.createElement("canvas");

    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext("2d", {
      alpha: true
    });

    if (!ctx) {
      throw new Error("Image processing is unavailable.");
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    ctx.drawImage(image, 0, 0, width, height);

    const outputType = file.type === "image/png"
      ? "image/png"
      : IMAGE_SETTINGS.preferredFormat;

    const dataURL = canvas.toDataURL(
      outputType,
      IMAGE_SETTINGS.quality
    );

    return { src: dataURL, width, height };
  } finally {
    image.close();
  }
}

function imageDimensions(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();

    image.onload = () => resolve({
      width: image.naturalWidth,
      height: image.naturalHeight
    });

    image.onerror = reject;
    image.src = src;
  });
}


/* ==========================================
   OPTIMIZED PHOTO UPLOAD
   ========================================== */

function uploadPhotos(files) {
  if (!state.project || !files.length) return;

  const project = state.project;
  const projectId = project.id;
  const pageId = currentPage().id;
  const style = state.photoStyle;
  const findDestination = () => state.project === project && project.id === projectId && !$("editorView").hidden
    ? project.pages.find(page => page.id === pageId)
    : null;
  const uploadButton = document.querySelector(".upload-area");
  $("photoUpload").value = "";
  state.pendingUploads++;
  uploadButton?.classList.add("is-uploading");

  const cancelMessage = "Photos weren’t added because the original scrapbook or page is no longer available in this editor.";
  // Process overlapping batches in selection order, using each batch's captured destination.
  const batch = state.uploadQueue.then(async () => {
    if (!findDestination()) {
      notify(cancelMessage);
      return;
    }

    const photos = [];
    let failed = 0;
    let lastError = "";
    for (let index = 0; index < files.length; index++) {
      const file = files[index];

      notify(
        `Adding photo ${index + 1} of ${files.length}…`
      );

      try {
        const result = await readImage(file);

        const ratio = result.width / result.height;

        let width = 240;
        let height = Math.round(width / ratio);

        if (height > 330) {
          height = 330;
          width = Math.round(height * ratio);
        }

        width = Math.max(80, width);
        height = Math.max(80, height);

        if (style === "polaroid") {
          height += 35;
        }

        photos.push({
          src: result.src,
          style,
          x: 100 + Math.random() * 150,
          y: 150 + Math.random() * 200,
          width,
          height,
          rotation: Math.round(Math.random() * 12 - 6)
        });

      } catch (error) {
        failed++;
        console.error(`Upload failed: ${file.name}`, error);
        lastError = `${file.name}: ${error.message}`;
      }
    }

    const successful = photos.length;
    if (successful) {
      const stored = await getProject(projectId);
      const lastSaved = state.projects.find(entry => entry.id === projectId);
      const wasSaved = lastSaved?.pages.some(page => page.id === pageId);
      const destination = findDestination();
      if (!destination || !stored || (wasSaved && !stored.pages.some(page => page.id === pageId))) {
        notify(failed ? cancelMessage + " Last issue: " + lastError : cancelMessage);
        return;
      }
      if (state.gesture) cancelEditorGesture();
      const editingDestination = currentPage() === destination;
      for (const photo of photos) {
        const item = createItem("photo", photo, destination);
        destination.items.push(item);
        if (editingDestination) state.selectedId = item.id;
      }
      recordHistory();
      if (editingDestination) renderEditor();
    }
    const added = successful === 1 ? "One photo added." : `${successful} photos added.`;
    if (!failed) notify(added);
    else if (!successful && failed === 1) notify(lastError);
    else notify(`${added} ${failed} couldn’t be added. Last issue: ${lastError}`);
  }).catch(error => {
    console.error("Photo upload failed:", error);
    notify("Couldn’t check where to add these photos. Try adding them again.");
  }).finally(() => {
    if (--state.pendingUploads === 0) uploadButton?.classList.remove("is-uploading");
  });
  state.uploadQueue = batch;
  return batch;
}

/* ==========================================
   TEXT AND STICKERS
   ========================================== */

function addText() {
  const text = $("textContent").value.trim();

  if (!text) {
    notify("Write something first!");
    return;
  }

  const item = createItem("text", {
    text,
    color: $("textColor").value,
    font: $("fontSelect").value,
    fontSize: Number($("fontSizeInput").value) || 28,
    x: 150,
    y: 250,
    width: 300,
    height: 130
  });

  addItem(item);
  $("textContent").value = "";

  notify("Text added to your page!");
}


function addSticker(value, isImage = false) {
  if (!state.project || !currentPage()) return;

  const properties = {
    x: 240,
    y: 310,
    width: 120,
    height: 120
  };

  if (isImage) {
    properties.src = `assets/stickers/${value}`;
    properties.sticker = value.replace(/\.png$/i, "");
  } else {
    properties.sticker = value;
    properties.width = 90;
    properties.height = 90;
  }

  const item = createItem("sticker", properties);

  addItem(item);
  notify("Sticker added to your scrapbook!");
}

/* ==========================================
   BACKGROUND COLORS
   ========================================== */

function changePaper(color) {
  if (!currentPage()) return;

  if (currentPage().background === color) return;

  currentPage().background = color;

  recordHistory();
  renderEditor();
}

/* ==========================================
   OBJECT ACTIONS
   ========================================== */

function modifySelected(callback) {
  const item = findItem(state.selectedId);
  if (!item) return;

  const { x, y, rotation } = item;
  callback(item);
  if (item.x === x && item.y === y && item.rotation === rotation) return;

  updateItemGeometry(item);
  recordHistory();
}

function updateItemGeometry(item) {
  const selector = `.canvas-item[data-item-id="${CSS.escape(item.id)}"]`;
  const element = $("scrapbookCanvas").querySelector(selector);
  if (element) applyItemStyle(element, item);
}

function rotateSelected(degrees) {
  modifySelected(item => {
    item.rotation = ((item.rotation || 0) + degrees) % 360;
  });
}

function duplicateSelected() {
  const original = findItem(state.selectedId);
  if (!original) return;

  const copy = clone(original);

  copy.id = uid();
  copy.x = clamp(copy.x + 25, 0, PAGE_WIDTH - copy.width);
  copy.y = clamp(copy.y + 25, 0, PAGE_HEIGHT - copy.height);
  copy.z = Math.max(
    0,
    ...currentPage().items.map(item => item.z)
  ) + 1;

  addItem(copy);
}

function deleteSelected() {
  if (!state.selectedId) return;

  currentPage().items = currentPage().items.filter(
    item => item.id !== state.selectedId
  );

  state.selectedId = null;

  recordHistory();
  renderEditor();
}

function moveLayer(direction) {
  const items = [...currentPage().items].sort(
    (a, b) => a.z - b.z
  );

  const index = items.findIndex(
    item => item.id === state.selectedId
  );

  const targetIndex = index + direction;

  if (
    index < 0 ||
    targetIndex < 0 ||
    targetIndex >= items.length
  ) {
    return;
  }

  [items[index], items[targetIndex]] =
    [items[targetIndex], items[index]];

  items.forEach((item, i) => {
    item.z = i + 1;
  });

  recordHistory();
  renderEditor();
}

function renderLayers() {
  const list = $("layersList");
  const focused = list.contains(document.activeElement) ? document.activeElement : null;

  const items = [...(currentPage()?.items || [])].sort(
    (a, b) => b.z - a.z
  );

  if (!items.length) {
    if (!list.querySelector(".layers-empty")) {
      const message = document.createElement("p");
      message.className = "layers-empty";
      message.textContent = "Your page is waiting for something lovely.";
      list.replaceChildren(message);
    }
    selectItem(state.selectedId);
    return;
  }

  const rows = new Map();
  const ids = new Set(items.map(item => String(item.id)));
  for (const row of [...list.children]) {
    if (ids.has(row.dataset.itemId)) rows.set(row.dataset.itemId, row);
    else row.remove();
  }

  items.forEach((item, index) => {
    const button = rows.get(String(item.id)) || createLayerButton(item.id);
    const label = item.type === "photo"
      ? "Photo"
      : item.type === "sticker"
        ? item.src
          ? `Sticker: ${(item.sticker || "Image").replace(/_/g, " ")}`
          : `Sticker: ${item.sticker}`
        : item.type === "memory"
          ? memoryProperties(item).title
          : item.text.slice(0, 24) || "Text";

    const labelSpan = button.querySelector(".layer-label");
    if (labelSpan.textContent !== label) labelSpan.textContent = label;

    const position = list.children[index];
    if (button !== position) list.insertBefore(button, position || null);
  });

  if (focused?.isConnected && document.activeElement !== focused) {
    focused.focus({ preventScroll: true });
  }
  selectItem(state.selectedId);
}

function createLayerButton(id) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "layer-item layer-draggable";
  button.dataset.itemId = id;
  button.draggable = true;

  const handle = document.createElement("span");
  handle.className = "layer-drag-handle";
  handle.textContent = "⠿";
  handle.setAttribute("aria-hidden", "true");

  const label = document.createElement("span");
  label.className = "layer-label";
  button.append(handle, label);
  button.onclick = () => selectItem(id);

  // Start dragging
  button.addEventListener("dragstart", event => {
    if (compactEditor.matches && matchMedia("(pointer: coarse)").matches) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", id);

    button.classList.add("dragging");
  });

  // Highlight the layer being hovered over
  button.addEventListener("dragover", event => {
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";

    document.querySelectorAll(".layer-item").forEach(layer => {
      layer.classList.remove("drag-over");
    });

    button.classList.add("drag-over");
  });

  // Reorder when dropped
  button.addEventListener("drop", event => {
    event.preventDefault();
    event.stopPropagation();

    const draggedId = event.dataTransfer.getData("text/plain");
    const targetId = id;

    if (draggedId === targetId) return;

    reorderLayers(draggedId, targetId);
  });

  button.addEventListener("dragend", () => {
    document.querySelectorAll(".layer-item").forEach(layer => {
      layer.classList.remove("dragging", "drag-over");
    });
  });

  return button;
}


function reorderLayers(draggedId, targetId) {
  const page = currentPage();
  if (!page) return;

  const orderedItems = [...page.items].sort(
    (a, b) => b.z - a.z
  );

  const draggedIndex = orderedItems.findIndex(
    item => String(item.id) === String(draggedId)
  );

  const targetIndex = orderedItems.findIndex(
    item => String(item.id) === String(targetId)
  );

  if (
    draggedIndex === -1 ||
    targetIndex === -1 ||
    draggedIndex === targetIndex
  ) {
    return;
  }

  // Remove the dragged layer from its old position
  const [draggedItem] = orderedItems.splice(draggedIndex, 1);

  // Insert it into its new position
  orderedItems.splice(targetIndex, 0, draggedItem);

  // Update stacking order
  // Higher z-index means closer to the front
  orderedItems.forEach((item, index) => {
    item.z = orderedItems.length - index;
  });

  // Keep the moved layer selected
  state.selectedId = draggedItem.id;

  // Record the change for Undo/Redo and automatic saving
  recordHistory();

  // Refresh canvas and layer list
  renderEditor();
}

/* ==========================================
   MULTIPLE PAGES
   ========================================== */

function switchPage(index) {
  if (
    index < 0 ||
    index >= state.project.pages.length
  ) {
    return;
  }

  state.pageIndex = index;
  state.selectedId = null;

  recordHistory();
  renderEditor();
}

function addPage() {
  state.project.pages.push(createPage());
  state.pageIndex = state.project.pages.length - 1;
  state.selectedId = null;

  recordHistory();
  renderEditor();
  notify("New page added!");
}

function deletePage(event) {
  if (state.project.pages.length <= 1) return;

  askConfirmation(
    "Delete this page?",
    `Page ${state.pageIndex + 1} and its items will be removed. You can restore it with Undo while editing.`,
    async () => {
      state.project.pages.splice(state.pageIndex, 1);

      state.pageIndex = Math.min(
        state.pageIndex,
        state.project.pages.length - 1
      );

      state.selectedId = null;

      recordHistory();
      renderEditor();
      notify("Page deleted.");
    },
    event.currentTarget
  );
}

/* ==========================================
   ZOOM
   ========================================== */

function updateZoom() {
  const wrapper = $("canvasScaleWrapper");
  const canvas = $("scrapbookCanvas");

  wrapper.style.width = `${PAGE_WIDTH * state.zoom}px`;
  wrapper.style.height = `${PAGE_HEIGHT * state.zoom}px`;
  wrapper.style.setProperty("--canvas-handle-target", `${44 / state.zoom}px`);

  canvas.style.transform = `scale(${state.zoom})`;

  $("zoomLabel").textContent =
    `${Math.round(state.zoom * 100)}%`;
}

function setZoom(value) {
  cancelEditorGesture();
  state.zoom = clamp(value, compactEditor.matches ? 0.15 : 0.25, 1.5);
  updateZoom();
}

function fitCanvas() {
  if ($("editorView").hidden) return;

  const area = $("canvasScrollArea");

  const inset = compactEditor.matches ? 16 : 40;
  const availableWidth = Math.max(
    100,
    area.clientWidth - inset
  );

  const availableHeight = Math.max(
    100,
    area.clientHeight - inset
  );

  setZoom(Math.min(
    1,
    availableWidth / PAGE_WIDTH,
    availableHeight / PAGE_HEIGHT
  ));
}

/* ==========================================
   TOOL PANELS
   ========================================== */

function setTool(name) {
  state.tool = name;
  if (name === "stickers") {
    $("stickersPanel").querySelectorAll("img[data-src]").forEach(image => {
      image.src = image.dataset.src;
      delete image.dataset.src;
    });
  }

  document.querySelectorAll("[data-tool]").forEach(btn => {
    btn.classList.toggle(
      "active",
      btn.dataset.tool === name
    );
  });

  document.querySelectorAll(".tool-panel").forEach(panel => {
    const active = panel.dataset.panel === name;

    panel.hidden = !active;
    panel.classList.toggle("active", active);
  });

  const titles = {
    photos: "Add photos",
    text: "Add text",
    stickers: "Stickers",
    background: "Paper colours",
    layers: "Layers"
  };

  $("optionsTitle").textContent = titles[name];

  $("editorOptions").hidden = false;
  updateToolExpansion();
}

function updateToolExpansion() {
  document.querySelectorAll("[data-tool]").forEach(button => {
    const open = button.dataset.tool === state.tool && !$("editorOptions").hidden;
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-controls", "editorOptions");
    button.classList.toggle("active", open);
  });
}

function closeToolOptions(restoreFocus = false) {
  $("editorOptions").hidden = true;
  updateToolExpansion();
  if (restoreFocus) document.querySelector(`[data-tool="${state.tool}"]`).focus();
}

function setupMemoryEditor() {
  const form = $("memoryForm");
  const title = $("memoryTitle");
  const message = $("memoryMessage");
  const color = $("memoryColor");
  const error = $("memoryError");

  function updatePreview() {
    $("memoryTitleCount").textContent = `${title.value.length} / ${title.maxLength}`;
    $("memoryMessageCount").textContent = `${message.value.length} / ${message.maxLength}`;
    populateMemoryCover($("memoryPreview"), memoryProperties({
      memoryTitle: title.value,
      memoryColor: color.value
    }));
  }

  function openMemoryEditor(event) {
    if (!currentPage() || state.activeModal) return;
    const selected = findItem(state.selectedId);
    const item = event.currentTarget.id === "editMemoryBtn" && selected?.type === "memory"
      ? selected : null;
    form.reset();
    if (item) {
      const memory = memoryProperties(item);
      title.value = typeof item.memoryTitle === "string" ? item.memoryTitle.slice(0, title.maxLength) : "";
      message.value = memory.message;
      color.value = memory.colorKey;
    }
    error.hidden = true;
    title.removeAttribute("aria-invalid");
    message.removeAttribute("aria-invalid");
    $("memoryDialogTitle").textContent = item ? "Edit Secret Memory" : "Add Secret Memory";
    $("memorySubmitBtn").textContent = item ? "Save Memory" : "Add Memory";
    updatePreview();
    openModal("memoryModal", item ? "memoryMessage" : "memoryTitle", event.currentTarget);
    state.activeModal.memoryId = item?.id;
  }

  $("addMemoryBtn").onclick = openMemoryEditor;
  $("mobileMemoryBtn").onclick = openMemoryEditor;
  $("editMemoryBtn").onclick = openMemoryEditor;
  $("memoryCancelBtn").onclick = () => closeModal("memoryModal");
  form.oninput = () => {
    error.hidden = true;
    title.removeAttribute("aria-invalid");
    message.removeAttribute("aria-invalid");
    updatePreview();
  };
  form.onchange = updatePreview;
  form.onsubmit = event => {
    event.preventDefault();
    const modal = state.activeModal;
    if (modal?.dialog.id !== "memoryModal" || !currentPage()) return;

    const invalidTitle = title.value.length > title.maxLength;
    if (invalidTitle || !message.value.trim() || message.value.length > message.maxLength) {
      const input = invalidTitle ? title : message;
      error.textContent = invalidTitle ? "Use 40 characters or fewer for the title."
        : !message.value.trim() ? "Write a hidden message first."
        : "Use 240 characters or fewer for the message.";
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }

    const properties = {
      memoryTitle: title.value.trim(),
      memoryMessage: message.value,
      memoryColor: Object.hasOwn(MEMORY_COLORS, color.value) ? color.value : "pink"
    };
    const item = findItem(modal.memoryId);
    if (item) {
      if (Object.keys(properties).some(key => item[key] !== properties[key])) {
        Object.assign(item, properties);
        recordHistory();
        renderEditor();
      }
    } else {
      addItem(createItem("memory", { width: 260, ...properties }));
    }
    closeModal("memoryModal");
  };
}

function setupEditorControls() {
  updateToolExpansion();
  document.querySelectorAll("[data-tool]").forEach(btn => {
    btn.onclick = () => {
      if (compactEditor.matches && btn.getAttribute("aria-expanded") === "true") {
        closeToolOptions(true);
        return;
      }
      setTool(btn.dataset.tool);
      if (compactEditor.matches) $("optionsCloseBtn").focus();
    };
  });
  document.querySelectorAll(".sticker-option").forEach(btn => {
    btn.onclick = () => {
      const imageFile = btn.dataset.stickerImage;

      if (imageFile) {
        addSticker(imageFile, true);
      } else if (btn.dataset.sticker) {
        addSticker(btn.dataset.sticker);
      }
    };
  });

  $("optionsCloseBtn").onclick = () => closeToolOptions(compactEditor.matches);
  $("mobileLayerForward").onclick = () => moveLayer(1);
  $("mobileLayerBackward").onclick = () => moveLayer(-1);
  $("mobileLayerDelete").onclick = () => {
    deleteSelected();
    ($("layersList").querySelector("button") || document.querySelector('[data-tool="layers"]')).focus();
  };

  $("photoUpload").onchange = (event) => {
    uploadPhotos(Array.from(event.target.files));
  };

  document.querySelectorAll(".photo-style").forEach(btn => {
    btn.onclick = () => {
      state.photoStyle = btn.dataset.photoStyle;

      document.querySelectorAll(".photo-style").forEach(b => {
        b.classList.toggle("active", b === btn);
      });
    };
  });

  $("addTextBtn").onclick = addText;
  $("editSelectedTextBtn").onclick = () => editItemText(state.selectedId);
  setupMemoryEditor();
  $("itemWidth").min = $("itemHeight").min = MIN_ITEM_SIZE;
  $("itemWidth").max = PAGE_WIDTH;
  $("itemHeight").max = PAGE_HEIGHT;
  $("itemSizeForm").onsubmit = applySelectedItemSize;

  document.querySelectorAll(".paper-option").forEach(btn => {
    btn.onclick = () => changePaper(btn.dataset.paper);
  });

  $("customPaperColor").onchange = (event) => {
    changePaper(event.target.value);
  };

  $("rotateLeftBtn").onclick = () => rotateSelected(-15);
  $("rotateRightBtn").onclick = () => rotateSelected(15);

  $("duplicateItemBtn").onclick = duplicateSelected;
  $("deleteItemBtn").onclick = deleteSelected;

  $("bringForwardBtn").onclick = () => moveLayer(1);
  $("sendBackwardBtn").onclick = () => moveLayer(-1);

  $("prevPageBtn").onclick = () =>
    switchPage(state.pageIndex - 1);

  $("nextPageBtn").onclick = () =>
    switchPage(state.pageIndex + 1);

  $("addPageBtn").onclick = addPage;
  $("deletePageBtn").onclick = deletePage;

  $("undoBtn").onclick = undo;
  $("redoBtn").onclick = redo;

  $("zoomInBtn").onclick = () =>
    setZoom(state.zoom + 0.1);

  $("zoomOutBtn").onclick = () =>
    setZoom(state.zoom - 0.1);

  $("resetZoomBtn").onclick = fitCanvas;

  $("saveProjectBtn").onclick = saveFromEditor;

  $("projectTitleInput").addEventListener("input", syncUnloadProtection);
  $("projectTitleInput").addEventListener(
    "change",
    (event) => {
      if (!state.project) return;

      const name = event.target.value.trim();

      if (!name) {
        event.target.value = state.project.name;
        syncUnloadProtection();
        return;
      }

      if (name === state.project.name) {
        syncUnloadProtection();
        return;
      }

      state.project.name = name;
      recordHistory();
    }
  );

  $("saveConflictCopyBtn").onclick = saveConflictCopy;
  $("exportBtn").onclick = exportPNG;

  $("sortSelect").onchange = renderLibrary;
}

/* ==========================================
   PNG EXPORT
   ========================================== */

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image();

    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = src;
  });
}

function drawPhoto(ctx, image, item) {
  const style = item.style || "polaroid";

  const padding = style === "rounded" ? 0 :
    style === "classic" ? 7 : 10;

  const bottomPadding = style === "polaroid" ? 38 : padding;

  if (style !== "rounded") {
    ctx.fillStyle = "#FFFFFF";
    ctx.shadowColor = "rgba(0,0,0,0.18)";
    ctx.shadowBlur = 16;
    ctx.shadowOffsetY = 7;

    ctx.fillRect(
      -item.width / 2,
      -item.height / 2,
      item.width,
      item.height
    );

    ctx.shadowColor = "transparent";
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
  }

  const x = -item.width / 2 + padding;
  const y = -item.height / 2 + padding;

  const w = item.width - padding * 2;
  const h = item.height - padding - bottomPadding;

  ctx.save();

  if (style === "rounded") {
    const radius = 15;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.clip();
  }

  const scale = Math.max(
    w / image.naturalWidth,
    h / image.naturalHeight
  );

  const sw = w / scale;
  const sh = h / scale;

  const sx = (image.naturalWidth - sw) / 2;
  const sy = (image.naturalHeight - sh) / 2;

  ctx.drawImage(
    image,
    sx, sy, sw, sh,
    x, y, w, h
  );

  ctx.restore();
}

function wrapText(ctx, text, maxWidth) {
  const lines = [];

  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/\s+/);
    let line = "";

    for (const word of words) {
      const test = line ? `${line} ${word}` : word;

      if (ctx.measureText(test).width > maxWidth && line) {
        lines.push(line);
        line = word;
      } else {
        line = test;
      }
    }

    lines.push(line);
  }

  return lines;
}

async function drawExportItem(ctx, item) {
  ctx.save();

  ctx.translate(
    item.x + item.width / 2,
    item.y + item.height / 2
  );

  ctx.rotate((item.rotation || 0) * Math.PI / 180);

  if (item.type === "memory") {
    const memory = memoryProperties(item);
    ctx.translate(-item.width / 2, -item.height / 2);
    paintMemoryCover(ctx, item.width, item.height, memory);
  }

  if (item.type === "photo") {
    const image = await loadImage(item.src);
    drawPhoto(ctx, image, item);
  }

  if (item.type === "text") {
    const size = item.fontSize || 28;

    ctx.fillStyle = item.color || "#795D58";
    ctx.font = `${size}px ${fontFamily(item.font)}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";

    const lines = wrapText(
      ctx,
      item.text,
      Math.max(20, item.width - 16)
    );

    ctx.beginPath();
    ctx.rect(
      -item.width / 2,
      -item.height / 2,
      item.width,
      item.height
    );
    ctx.clip();

    lines.forEach((line, index) => {
      ctx.fillText(
        line,
        -item.width / 2 + 8,
        -item.height / 2 + 8 + index * size * 1.3
      );
    });
  }

  
if (item.type === "sticker") {
  if (item.src) {
    const image = await loadImage(item.src);

    // Preserve transparent background and aspect ratio
    const scale = Math.min(
      item.width / image.naturalWidth,
      item.height / image.naturalHeight
    );

    const drawWidth = image.naturalWidth * scale;
    const drawHeight = image.naturalHeight * scale;

    ctx.drawImage(
      image,
      -drawWidth / 2,
      -drawHeight / 2,
      drawWidth,
      drawHeight
    );
  } else {
    // Export existing emoji stickers
    const size = Math.min(item.width, item.height) * 0.75;

    ctx.font =
      `${size}px "Apple Color Emoji", "Segoe UI Emoji", sans-serif`;

    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    ctx.fillText(item.sticker, 0, 0);
  }
}
  ctx.restore();
}

async function exportPNG() {
  const button = $("exportBtn");
  if (!state.project || button.disabled) return;
  button.disabled = true;

  try {
    const { name } = state.project;
    const pageNumber = state.pageIndex + 1;
    const page = clone(currentPage());
    await document.fonts.ready;

    const canvas = document.createElement("canvas");
    canvas.width = PAGE_WIDTH * 2;
    canvas.height = PAGE_HEIGHT * 2;

    const ctx = canvas.getContext("2d");
    ctx.scale(2, 2);

    ctx.fillStyle = page.background;
    ctx.fillRect(0, 0, PAGE_WIDTH, PAGE_HEIGHT);

    const items = [...page.items].sort(
      (a, b) => a.z - b.z
    );

    for (const item of items) {
      await drawExportItem(ctx, item);
    }

    const blob = await new Promise(resolve => {
      canvas.toBlob(resolve, "image/png");
    });

    if (!blob) throw new Error("PNG generation failed");

    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");

    const safeName = name
      .replace(/[^a-z0-9_-]+/gi, "-")
      .slice(0, 50);

    link.href = url;
    link.download =
      `${safeName}-page-${pageNumber}.png`;

    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(() => URL.revokeObjectURL(url), 1000);

    notify("PNG download requested for this page.");
  } catch (error) {
    console.error(error);
    notify("Couldn’t make a PNG of this page. Try Export PNG again.");
  } finally {
    button.disabled = false;
  }
}

/* ==========================================
   KEYBOARD SHORTCUTS
   ========================================== */

function setupKeyboard() {
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || state.activeModal) return;
    if ($("editorView").hidden || !state.project) return;

    const target = event.target;

    const typing = target.isContentEditable ||
      target.matches("input, textarea, select");

    if (typing) return;

    const command = event.ctrlKey || event.metaKey;

    if (command && event.key.toLowerCase() === "z") {
      event.preventDefault();

      if (event.shiftKey) redo();
      else undo();

      return;
    }

    if (command && event.key.toLowerCase() === "y") {
      event.preventDefault();
      redo();
      return;
    }

    if (command && event.key.toLowerCase() === "s") {
      event.preventDefault();
      saveFromEditor();
      return;
    }

    if (
      (event.key === "Delete" ||
       event.key === "Backspace") &&
      state.selectedId
    ) {
      event.preventDefault();
      deleteSelected();
      return;
    }

    if (command && event.key.toLowerCase() === "d") {
      event.preventDefault();
      duplicateSelected();
      return;
    }

    if (
      state.selectedId &&
      ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]
        .includes(event.key)
    ) {
      event.preventDefault();

      const step = event.shiftKey ? 10 : 1;

      modifySelected(item => {
        if (event.key === "ArrowUp") item.y -= step;
        if (event.key === "ArrowDown") item.y += step;
        if (event.key === "ArrowLeft") item.x -= step;
        if (event.key === "ArrowRight") item.x += step;

        item.x = clamp(item.x, 0, PAGE_WIDTH - item.width);
        item.y = clamp(item.y, 0, PAGE_HEIGHT - item.height);
      });
    }
  });
}


/* ==========================================
   BROWSER STORAGE INFORMATION
   ========================================== */

async function checkStorageUsage() {
  if (!navigator.storage?.estimate) {
    console.log(
      "Storage estimation is not supported in this browser."
    );
    return null;
  }

  try {
    const estimate = await navigator.storage.estimate();

    const usage = estimate.usage || 0;
    const quota = estimate.quota || 0;

    const percentage = quota > 0
      ? (usage / quota) * 100
      : 0;

    console.log("SCRAPBOOK STUDIO STORAGE");
    console.table({
      "Storage used": formatBytes(usage),
      "Estimated quota": formatBytes(quota),
      "Quota used": `${percentage.toFixed(2)}%`
    });

    return {
      usage,
      quota,
      percentage
    };
  } catch (error) {
    console.warn("Could not estimate storage:", error);
    return null;
  }
}

// Available from Chrome DevTools Console.
window.checkScrapbookStorage = checkStorageUsage;


/* ==========================================
   INITIALIZATION
   ========================================== */

async function initialize() {
  $("footerYear").textContent = new Date().getFullYear();

  setupNavigation();
  setupModals();
  setupEditorControls();
  setupCanvasGestures();
  setupKeyboard();
  setupFlipbookPreview();

  window.addEventListener("resize", () => {
    if (!$("editorView").hidden) {
      fitCanvas();
    }
    if (!$("readingView").hidden){
      readingTurnAnimation?.finish();
      fitReadingPage();
    }
  });

  const viewport = window.visualViewport;
  if (viewport) {
    const syncDialogViewport = () => {
      const root = document.documentElement.style;
      root.setProperty("--dialog-viewport-height", `${viewport.height}px`);
      root.setProperty("--dialog-viewport-top", `${viewport.offsetTop}px`);
    };
    viewport.addEventListener("resize", syncDialogViewport);
    viewport.addEventListener("scroll", syncDialogViewport);
    syncDialogViewport();
  }

  window.addEventListener("pagehide", () => {
    if (state.project) {
      clearTimeout(state.saveTimer);
      saveProject().catch(error => { if (!(error instanceof SaveConflict)) console.error(error); });
    }
  });

  try {
    state.db = await openDatabase();
    await reloadProjects();

    initializePublicNavigation();
  } catch (error) {
    console.error("Database initialization failed:", error);

    notify(
      "This browser couldn’t open scrapbook storage. Try a regular browsing window with site storage enabled."
    );
  }

  refreshIcons();
}

document.addEventListener("DOMContentLoaded", initialize);


/* ==========================================
   FONT PICKER — LIVE FONT PREVIEW
   ========================================== */

function updateFontPickerPreview() {
  const select = document.getElementById("fontSelect");

  if (!select) return;

  const fonts = {
    serif: '"Playfair Display", Georgia, serif',
    sans: '"DM Sans", Arial, sans-serif',
    mono: '"DM Mono", monospace',
    handwriting: '"Comic Sans MS", cursive'
  };

  select.style.setProperty(
    "font-family",
    fonts[select.value] || fonts.serif,
    "important"
  );
}

document.getElementById("fontSelect")
  ?.addEventListener("change", updateFontPickerPreview);

updateFontPickerPreview();


/* ==========================================
   TEXT SIZE — LIVE ADJUSTMENT
   ========================================== */

function setupTextSizeControls() {

  const slider = $("fontSizeSlider");
  const numberInput = $("fontSizeInput");

  if (!slider || !numberInput) return;

  function updateSize(value, saveHistory = false) {

    const size = Math.max(
      12,
      Math.min(100, Number(value) || 28)
    );

    slider.value = size;
    numberInput.value = size;

    const selectedItem = state.selectedId
      ? findItem(state.selectedId)
      : null;

    // Only resize selected text items
    if (!selectedItem || selectedItem.type !== "text") {
      return;
    }

    if (selectedItem.fontSize === size) return;

    selectedItem.fontSize = size;

    // Update the visible text immediately
    const element = Array.from(
      document.querySelectorAll(
        "#scrapbookCanvas .canvas-item"
      )
    ).find(el => el.dataset.itemId === selectedItem.id);

    if (element) {
      element.style.fontSize = `${size}px`;
    }

    if (saveHistory) {
      recordHistory();
    }
  }

  // Slider: live preview while dragging
  slider.addEventListener("input", () => {
    updateSize(slider.value);
  });

  // Save one history entry after slider change
  slider.addEventListener("change", () => {
    const selectedItem = state.selectedId
      ? findItem(state.selectedId)
      : null;

    if (selectedItem?.type === "text") {
      recordHistory();
    }
  });

  // Number input: apply and save
  numberInput.addEventListener("change", () => {
    updateSize(numberInput.value, true);
  });

}

setupTextSizeControls();
