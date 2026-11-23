
"use strict";

/* ==========================================
   SCRAPBOOK STUDIO — APPLICATION
   ========================================== */

const DB_NAME = "ScrapbookStudioDB";
const DB_VERSION = 1;
const STORE_NAME = "scrapbooks";

const PAGE_WIDTH = 650;
const PAGE_HEIGHT = 850;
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

function estimateDataURLBytes(dataURL) {
  if (typeof dataURL !== "string") return 0;

  const comma = dataURL.indexOf(",");
  if (comma < 0) return 0;

  const base64 = dataURL.slice(comma + 1);
  const padding = (base64.match(/=+$/) || [""])[0].length;

  return Math.max(
    0,
    Math.floor(base64.length * 3 / 4) - padding
  );
}

const $ = (id) => document.getElementById(id);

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
  toastTimer: null,
  modalReturnFocus: null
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
  if (window.lucide) {
    lucide.createIcons();
  }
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
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

const getAllProjects = () =>
  dbRequest("readonly", (store) => store.getAll());

const putProject = (project) =>
  dbRequest("readwrite", (store) => store.put(project));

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

function createItem(type, properties = {}) {
  const page = currentPage();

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

  window.scrollTo(0, 0);

  if (name === "library") renderLibrary();

  if (name === "editor") {
    renderEditor();
    requestAnimationFrame(fitCanvas);
  }

  refreshIcons();
}

function navigate(name) {
  if (name === "home" || name === "library") {
    showView(name);
    location.hash = name;
  }
}


/* ==========================================
   TWO-PAGE SCRAPBOOK READING
   ========================================== */

// Index of the first page in the current spread.
let readingPageIndex = 0;

// Prevent navigation conflicts.
let isPageFlipping = false;

/* Render one scrapbook page inside a frame */
function renderBookPage(container, page) {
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
    const element = createItemElement(item).cloneNode(true);

    element.classList.remove("selected");
    element.querySelector(".resize-handle")?.remove();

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
function renderReadingPage() {
  if (!state.project) return;

  const pages = state.project.pages;

  const leftPage = pages[readingPageIndex] || null;
  const rightPage = pages[readingPageIndex + 1] || null;

  renderBookPage($("readingLeftPage"), leftPage);
  renderBookPage($("readingRightPage"), rightPage);

  const firstNumber = readingPageIndex + 1;
  const lastNumber = Math.min(
    readingPageIndex + 2,
    pages.length
  );

  $("readingPageIndicator").textContent =
    firstNumber === lastNumber
      ? `Page ${firstNumber} of ${pages.length}`
      : `Pages ${firstNumber}–${lastNumber} of ${pages.length}`;

  $("readingPrevBtn").disabled =
    isPageFlipping || readingPageIndex === 0;

  $("readingNextBtn").disabled =
    isPageFlipping ||
    readingPageIndex + 2 >= pages.length;

  requestAnimationFrame(fitReadingPage);
}

async function flipReadingPage(direction) {
  if (!state.project || isPageFlipping) return;

  const pages = state.project.pages;
  const nextIndex = readingPageIndex + direction * 2;

  if (nextIndex < 0 || nextIndex >= pages.length) {
    return;
  }

  const book = $("readingBook");
  const leftFrame = book.querySelector(".reading-left-frame");
  const rightFrame = book.querySelector(".reading-right-frame");

  if (!book || !leftFrame || !rightFrame) return;

  isPageFlipping = true;

  const oldIndex = readingPageIndex;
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
    renderBookPage($("readingLeftPage"), oldLeft);
    renderBookPage($("readingRightPage"), newRight);
  } else {
    renderBookPage($("readingLeftPage"), newLeft);
    renderBookPage($("readingRightPage"), oldRight);
  }

  requestAnimationFrame(fitReadingPage);

  book.appendChild(sheet);
  book.classList.add("is-flipping");

  $("readingPrevBtn").disabled = true;
  $("readingNextBtn").disabled = true;

  const endAngle = forward ? -180 : 180;

  const reducedMotion = window.matchMedia(
    "(prefers-reduced-motion: reduce)"
  ).matches;

  try {
    const animation = sheet.animate(
      [
        {
          transform: "rotateY(0deg)",
          offset: 0
        },
        {
          transform: `rotateY(${endAngle / 2}deg)`,
          offset: 0.5
        },
        {
          transform: `rotateY(${endAngle}deg)`,
          offset: 1
        }
      ],
      {
        duration: reducedMotion ? 0 : 850,
        easing: "ease-in-out",
        fill: "forwards"
      }
    );

    await animation.finished;

  } catch (error) {
    console.warn("Page animation interrupted:", error);

  } finally {
    sheet.remove();
    book.classList.remove("is-flipping");

    readingPageIndex = nextIndex;
    isPageFlipping = false;

    renderReadingPage();
  }
}

async function openFlipbookPreview() {
  if (!state.project) return;

  try {
    await flushSave();

    // Open the spread containing the editor's current page.
    readingPageIndex =
      Math.floor(state.pageIndex / 2) * 2;

    $("readingTitle").textContent = state.project.name;

    showView("reading");
    renderReadingPage();
  } catch (error) {
    console.error("Could not open flipbook:", error);
    notify("Please save your scrapbook before previewing.");
  }
}

/* Return to the editor */
function closeFlipbookPreview() {
  if (!state.project) return;

  // Return to the first page of the viewed spread.
  state.pageIndex = readingPageIndex;

  showView("editor");
}

function setupFlipbookPreview() {
  $("previewBookBtn").onclick = openFlipbookPreview;

  $("readingEditBtn").onclick = closeFlipbookPreview;

  $("readingBackBtn").onclick = async () => {
    try {
      await flushSave();
      state.project = null;
      navigate("library");
    } catch (error) {
      console.error(error);
      notify("Could not save scrapbook.");
    }
  };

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
    showView("home");

    requestAnimationFrame(() => {
      $("features").scrollIntoView({
        behavior: "smooth"
      });
    });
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

  $("editorBackBtn").onclick = async () => {
    await flushSave();
    state.project = null;
    navigate("library");
  };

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

function openModal(id) {
  state.modalReturnFocus = document.activeElement;
  $(id).hidden = false;
  document.body.classList.add("modal-open");

  requestAnimationFrame(() => {
    $(id).querySelector("input, button")?.focus();
  });
}

function closeModal(id) {
  $(id).hidden = true;
  document.body.classList.remove("modal-open");
  state.modalReturnFocus?.focus?.();
}

function openCreateModal() {
  $("createScrapbookForm").reset();
  openModal("createModal");
  $("scrapbookName").focus();
}

function setupModals() {
  $("closeCreateModalBtn").onclick = () =>
    closeModal("createModal");

  $("createScrapbookForm").addEventListener(
    "submit",
    async (event) => {
      event.preventDefault();

      const name = $("scrapbookName").value.trim();
      const description =
        $("scrapbookDescription").value.trim();

      if (!name) return;

      try {
        await flushSave();

        const project = createProject(name, description);
        await putProject(project);
        await reloadProjects();

        closeModal("createModal");
        openProject(project.id);
        notify("Your scrapbook is ready!");
      } catch (error) {
        console.error(error);
        notify("Could not create scrapbook.");
      }
    }
  );

  $("confirmCancelBtn").onclick = () =>
    closeModal("confirmModal");

  $("confirmDeleteBtn").onclick = async () => {
    const action = state.pendingDelete;
    closeModal("confirmModal");
    state.pendingDelete = null;

    if (action) await action();
  };

  ["createModal", "confirmModal"].forEach(id => {
    $(id).addEventListener("mousedown", (event) => {
      if (event.target === $(id)) closeModal(id);
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;

    if (!$("confirmModal").hidden) {
      closeModal("confirmModal");
    } else if (!$("createModal").hidden) {
      closeModal("createModal");
    } else {
      selectItem(null);
    }
  });
}

function askConfirmation(message, action) {
  $("confirmModalMessage").textContent = message;
  state.pendingDelete = action;
  openModal("confirmModal");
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

    card.querySelector(".card-open-btn").onclick =
      () => openProject(project.id);

    card.querySelector(".card-delete-btn").onclick = () => {
      askConfirmation(
        `Delete "${project.name}" and all its pages?`,
        async () => {
          try {
            await removeProject(project.id);
            await reloadProjects();
            renderLibrary();
            notify("Scrapbook deleted.");
          } catch (error) {
            console.error(error);
            notify("Could not delete scrapbook.");
          }
        }
      );
    };

    grid.appendChild(card);
  });

  refreshIcons();
}

function openProject(id) {
  const project = state.projects.find(p => p.id === id);

  if (!project) {
    notify("Scrapbook not found.");
    return;
  }

  state.project = clone(project);
  state.pageIndex = 0;
  state.selectedId = null;
  state.history = [];
  state.historyIndex = -1;

  resetHistory();
  showView("editor");
}

/* ==========================================
   SAVE MANAGEMENT
   ========================================== */

function setSaveStatus(message) {
  const element = $("saveStatus");
  element.textContent = message;
}

function scheduleSave() {
  if (!state.project) return;

  state.project.updatedAt = dateNow();
  state.saveRevision++;

  setSaveStatus("Saving...");

  clearTimeout(state.saveTimer);

  state.saveTimer = setTimeout(() => {
    state.saveTimer = null;
    saveProject().catch(console.error);
  }, 650);
}


async function saveProject() {
  if (!state.project) return;

  const snapshot = clone(state.project);
  const revision = state.saveRevision;

  const operation = async () => {
    try {
      await putProject(snapshot);

      const index = state.projects.findIndex(
        p => p.id === snapshot.id
      );

      if (index >= 0) {
        state.projects[index] = snapshot;
      } else {
        state.projects.push(snapshot);
      }

      state.savedRevision = Math.max(
        state.savedRevision,
        revision
      );

      if (
        state.project?.id === snapshot.id &&
        state.savedRevision === state.saveRevision
      ) {
        setSaveStatus("All changes saved");
      }

    } catch (error) {
      console.error("IndexedDB save failed:", error);

      setSaveStatus("Save failed");

      if (error?.name === "QuotaExceededError") {
        notify(
          "Browser storage is full. Export a backup before adding more photos."
        );
      } else {
        notify("Could not save scrapbook changes.");
      }

      throw error;
    }
  };

  const pending = state.saveQueue.then(operation);

  // Keep the queue usable even if a previous save fails.
  state.saveQueue = pending.catch(() => {});

  return pending;
}


async function flushSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = null;

  if (!state.project) return;

  await saveProject();
  await state.saveQueue;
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

  selectItem(state.selectedId);
  renderLayers();
  updateZoom();
  updateHistoryButtons();
  refreshIcons();
}

function createItemElement(item) {
  const element = document.createElement("div");

  element.className = `canvas-item item-${item.type}`;
  element.dataset.itemId = item.id;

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

  const handle = document.createElement("span");
  handle.className = "resize-handle";
  handle.setAttribute("aria-label", "Resize item");
  element.appendChild(handle);

  if (item.type === "photo" || item.type === "sticker" || item.type === "text"){
    const rotateHandle = document.createElement("span");

    rotateHandle.className = "rotate-handle";
    rotateHandle.setAttribute("aria-label", "Drag-to-rotate");
    rotateHandle.textContext = "↻";

    element.appendChild(rotateHandle);
  }

  applyItemStyle(element, item);

  element.addEventListener("pointerdown", (event) => {
    startGesture(event, item.id);
  });

  element.addEventListener("dblclick", () => {
    if (item.type !== "text") return;

    const next = prompt("Edit your text:", item.text);

    if (next === null || next === item.text) return;

    const target = findItem(item.id);
    if (!target) return;

    target.text = next;
    recordHistory();
    renderEditor();
  });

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
  state.selectedId = id && findItem(id) ? id : null;

  document.querySelectorAll(".canvas-item").forEach(el => {
    el.classList.toggle(
      "selected",
      el.dataset.itemId === state.selectedId
    );
  });

  $("selectionToolbar").hidden = !state.selectedId;

  // Synchronize text size with selected text
  const selectedText = state.selectedId
    ? findItem(state.selectedId)
    : null;

  if (selectedText?.type === "text") {
    const size = selectedText.fontSize || 28;

    $("fontSizeSlider").value = size;
    $("fontSizeInput").value = size;
  }


  document.querySelectorAll(".layer-item").forEach(el => {
    el.classList.toggle(
      "active",
      el.dataset.itemId === state.selectedId
    );
  });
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
  if (event.button !== 0) return;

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

  const dx = (event.clientX - gesture.startX) / state.zoom;
  const dy = (event.clientY - gesture.startY) / state.zoom;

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

    const minimumSize = 40;

    const nextWidth = Math.max(
      minimumSize,
      original.width + localDx
    );

    const nextHeight = Math.max(
      minimumSize,
      original.height + localDy
    );

    // Keep the opposite corner anchored while resizing.
    const widthChange = nextWidth - original.width;
    const heightChange = nextHeight - original.height;

    const centerShiftX =
      (widthChange * Math.cos(angle) -
       heightChange * Math.sin(angle)) / 2;

    const centerShiftY =
      (widthChange * Math.sin(angle) +
       heightChange * Math.cos(angle)) / 2;

    const originalCenterX =
      original.x + original.width / 2;

    const originalCenterY =
      original.y + original.height / 2;

    const newCenterX = originalCenterX + centerShiftX;
    const newCenterY = originalCenterY + centerShiftY;

    item.width = Math.min(nextWidth, PAGE_WIDTH);
    item.height = Math.min(nextHeight, PAGE_HEIGHT);

    item.x = clamp(
      newCenterX - item.width / 2,
      0,
      PAGE_WIDTH - item.width
    );

    item.y = clamp(
      newCenterY - item.height / 2,
      0,
      PAGE_HEIGHT - item.height
    );
  }

  gesture.changed =
    Math.abs(item.x - gesture.original.x) > 0.1 ||
    Math.abs(item.y - gesture.original.y) > 0.1 ||
    Math.abs(item.width - gesture.original.width) > 0.1 ||
    Math.abs(item.height - gesture.original.height) > 0.1 ||
    Math.abs(
      (item.rotation || 0) - (gesture.original.rotation || 0)
    ) > 0.1;

  const element = document.querySelector(
    `.canvas-item[data-item-id="${CSS.escape(item.id)}"]`
  );

  if (element) {
    applyItemStyle(element, item);
  }
}

function endGesture(event) {
  const gesture = state.gesture;

  if (!gesture || gesture.pointerId !== event.pointerId) {
    return;
  }

  state.gesture = null;

  if (event.type === "pointercancel") {
    const item = findItem(gesture.id);

    if (item) {
      Object.assign(item, gesture.original);
      renderEditor();
    }

    return;
  }

  if (gesture.changed) {
    recordHistory();
    renderLayers();
  }
}

function setupCanvasGestures() {
  const canvas = $("scrapbookCanvas");

  canvas.addEventListener("pointermove", moveGesture);
  canvas.addEventListener("pointerup", endGesture);
  canvas.addEventListener("pointercancel", endGesture);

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

    const optimizedBytes = estimateDataURLBytes(dataURL);

    return {
      src: dataURL,
      width,
      height,
      originalBytes: file.size,
      optimizedBytes,
      savedBytes: file.size - optimizedBytes
    };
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

async function uploadPhotos(files) {
  if (!state.project || !files.length) return;

  const uploadInput = $("photoUpload");

  let successful = 0;
  let failed = 0;
  let totalOriginal = 0;
  let totalOptimized = 0;

  const uploadButton = document.querySelector(".upload-area");

  uploadButton?.classList.add("is-uploading");

  try {
    for (let index = 0; index < files.length; index++) {
      const file = files[index];

      notify(
        `Optimizing photo ${index + 1} of ${files.length}...`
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

        if (state.photoStyle === "polaroid") {
          height += 35;
        }

        const item = createItem("photo", {
          src: result.src,
          style: state.photoStyle,
          x: 100 + Math.random() * 150,
          y: 150 + Math.random() * 200,
          width,
          height,
          rotation: Math.round(Math.random() * 12 - 6)
        });

        addItem(item);

        successful++;
        totalOriginal += result.originalBytes;
        totalOptimized += result.optimizedBytes;

      } catch (error) {
        failed++;
        console.error(`Upload failed: ${file.name}`, error);

        notify(
          `${file.name}: ${error.message}`
        );
      }
    }

    if (successful > 0) {
      const saved = totalOriginal - totalOptimized;

      console.log("SCRAPBOOK PHOTO OPTIMIZATION");
      console.table({
        "Photos added": successful,
        "Original size": formatBytes(totalOriginal),
        "Optimized size": formatBytes(totalOptimized),
        "Space saved": formatBytes(Math.max(0, saved))
      });

      notify(
        `${successful} photo(s) added! ` +
        `Optimized size: ${formatBytes(totalOptimized)}`
      );
    }

    if (failed > 0) {
      console.warn(`${failed} photo(s) could not be uploaded.`);
    }

  } finally {
    uploadInput.value = "";
    uploadButton?.classList.remove("is-uploading");
  }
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

  callback(item);
  recordHistory();
  renderEditor();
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
  list.replaceChildren();

  const items = [...(currentPage()?.items || [])].sort(
    (a, b) => b.z - a.z
  );

  if (!items.length) {
    const message = document.createElement("p");
    message.className = "layers-empty";
    message.textContent =
      "Your page is waiting for something lovely.";
    list.appendChild(message);
    return;
  }

  items.forEach(item => {
    const button = document.createElement("button");

    button.type = "button";
    button.className = "layer-item layer-draggable";
    button.dataset.itemId = item.id;
    button.draggable = true;

    const handle = document.createElement("span");
    handle.className = "layer-drag-handle";
    handle.textContent = "⠿";
    handle.setAttribute("aria-hidden", "true");

    const label = item.type === "photo"
      ? "Photo"
      : item.type === "sticker"
        ? item.src
          ? `Sticker: ${(item.sticker || "Image").replace(/_/g, " ")}`
          : `Sticker: ${item.sticker}`
        : item.text.slice(0, 24) || "Text";

    const labelSpan = document.createElement("span");
    labelSpan.className = "layer-label";
    labelSpan.textContent = label;

    button.appendChild(handle);
    button.appendChild(labelSpan);

    button.onclick = () => selectItem(item.id);

    // Start dragging
    button.addEventListener("dragstart", event => {
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);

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
      const targetId = item.id;

      if (draggedId === targetId) return;

      reorderLayers(draggedId, targetId);
    });

    button.addEventListener("dragend", () => {
      document.querySelectorAll(".layer-item").forEach(layer => {
        layer.classList.remove("dragging", "drag-over");
      });
    });

    list.appendChild(button);
  });

  selectItem(state.selectedId);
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

function deletePage() {
  if (state.project.pages.length <= 1) return;

  askConfirmation(
    "Delete this scrapbook page and everything on it?",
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
    }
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

  canvas.style.transform = `scale(${state.zoom})`;

  $("zoomLabel").textContent =
    `${Math.round(state.zoom * 100)}%`;
}

function setZoom(value) {
  state.zoom = clamp(value, 0.25, 1.5);
  updateZoom();
}

function fitCanvas() {
  if ($("editorView").hidden) return;

  const area = $("canvasScrollArea");

  const availableWidth = Math.max(
    100,
    area.clientWidth - 40
  );

  const availableHeight = Math.max(
    100,
    area.clientHeight - 40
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

  document.querySelectorAll(".tool-button").forEach(btn => {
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
    photos: "Add Photos",
    text: "Add Text",
    stickers: "Stickers",
    background: "Paper Colors",
    layers: "Your Layers"
  };

  $("optionsTitle").textContent = titles[name];

  $("editorOptions").hidden = false;
}

function setupEditorControls() {
  document.querySelectorAll(".tool-button").forEach(btn => {
    btn.onclick = () => setTool(btn.dataset.tool);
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

  $("optionsCloseBtn").onclick = () => {
    $("editorOptions").hidden = true;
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

  $("saveProjectBtn").onclick = async () => {
    try {
      await flushSave();
      notify("Scrapbook saved successfully!");
    } catch (error) {
      console.error(error);
    }
  };

  $("projectTitleInput").addEventListener(
    "change",
    (event) => {
      if (!state.project) return;

      const name = event.target.value.trim();

      if (!name) {
        event.target.value = state.project.name;
        return;
      }

      if (name === state.project.name) return;

      state.project.name = name;
      recordHistory();
    }
  );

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
  if (!state.project) return;

  const button = $("exportBtn");
  button.disabled = true;

  try {
    await document.fonts.ready;

    const canvas = document.createElement("canvas");
    canvas.width = PAGE_WIDTH * 2;
    canvas.height = PAGE_HEIGHT * 2;

    const ctx = canvas.getContext("2d");
    ctx.scale(2, 2);

    const page = currentPage();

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

    const safeName = state.project.name
      .replace(/[^a-z0-9_-]+/gi, "-")
      .slice(0, 50);

    link.href = url;
    link.download =
      `${safeName}-page-${state.pageIndex + 1}.png`;

    document.body.appendChild(link);
    link.click();
    link.remove();

    setTimeout(() => URL.revokeObjectURL(url), 1000);

    notify("Your scrapbook page was exported!");
  } catch (error) {
    console.error(error);
    notify("Could not export this page.");
  } finally {
    button.disabled = false;
  }
}

/* ==========================================
   KEYBOARD SHORTCUTS
   ========================================== */

function setupKeyboard() {
  document.addEventListener("keydown", (event) => {
    if ($("editorView").hidden || !state.project) return;

    const target = event.target;

    const typing = target.matches(
      "input, textarea, select, [contenteditable]"
    );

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
      flushSave().then(() => notify("Saved!"))
        .catch(console.error);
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
      fitReadingPage();
    }
  });

  window.addEventListener("pagehide", () => {
    if (state.project) {
      clearTimeout(state.saveTimer);
      saveProject().catch(console.error);
    }
  });

  try {
    state.db = await openDatabase();
    await reloadProjects();

    const initialView =
      location.hash === "#library" ? "library" : "home";

    showView(initialView);
  } catch (error) {
    console.error("Database initialization failed:", error);

    notify(
      "Browser storage is unavailable. Try a normal browser window."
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
