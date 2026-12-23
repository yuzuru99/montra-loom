/* Montra Loom v8 — Live-Simulated Official Execution, True Anti-Overlap & Before/After Rebalancing
 * - Typography: Sora (Display) + Manrope (UI) + JetBrains Mono (Numerals)
 * - Semantic Palette: Elysium Jade (#45e3b0) + Cobalt (#7da2ff) + Coral Overlap (#ff7f6b)
 * - Safety: Zero 0x000…0001 signable calldata, live eth_call + Montra 1.5x+150k gas, receipt confirmation, race guards
 */

(() => {
  "use strict";

  const ELYSIUM_CHAIN_ID_DEC = 99901;
  const ELYSIUM_CHAIN_ID_HEX = "0x1863d";
  const ELYSIUM_RPC_URL = "https://rpc.montramarkets.xyz";
  const ELYSIUM_CHAIN_PARAMS = {
    chainId: ELYSIUM_CHAIN_ID_HEX,
    chainName: "Elysium Mainnet",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: [ELYSIUM_RPC_URL],
    blockExplorerUrls: ["https://elysium.kinetiq.xyz/explorer"],
  };

  const state = {
    activeTab: "mix",
    overview: null,
    plan: null,
    flow: null,
    flowFilter: "all",
    flowPage: 1,

    budgetHype: 10,
    budgetValid: true,
    mode: "anti_overlap",
    slippageBps: 150,
    customWeights: { BEDROCK: 35, MEGACAP: 40, COMPUTE: 0, ELON: 25 },
    includeExistingInPlan: true,
    loomView: "new", // "new" | "combined"

    connectedWallet: null,
    connectedChainId: null,
    ownWalletData: null,

    inspectedAddress: null,
    inspectedWalletData: null,
    rebalanceSource: null, // "own" | "inspected" | null

    pendingTx: null,
    drawerContext: null,
    drawerRequestId: 0,
    mixPlanRequestId: 0,
    txSubmitting: false,
    txQueue: [],
    txQueueIdx: 0,
    txQueueDone: new Set(),
    txQueueAccount: null,
    batchExecMode: "atomic", // "atomic" (1-tx Multicall3) | "sequential" (step-by-step)

    animatedNums: {},
  };

  const $ = (id) => document.getElementById(id);
  const REDUCED_MOTION = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function fmtUsd(val) {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return "$0.00";
    if (Math.abs(n) >= 1000) {
      return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }
    if (Math.abs(n) > 0 && Math.abs(n) < 0.01) return "$" + n.toFixed(4);
    return "$" + n.toFixed(2);
  }

  function fmtNum(val, dec = 2) {
    const n = Number(val || 0);
    if (!Number.isFinite(n)) return "0";
    return n.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  function fmtHype(val, baseDec = 3) {
    const n = Number(val || 0);
    if (!Number.isFinite(n) || n === 0) return fmtNum(0, baseDec);
    const abs = Math.abs(n);
    if (abs < 0.001) return fmtNum(n, 5);
    if (abs < 0.1) return fmtNum(n, 4);
    return fmtNum(n, baseDec);
  }

  function fmtUnits(val) {
    if (val === null || val === undefined) return "—";
    const n = Number(val);
    if (n === 0) return "0";
    if (n >= 100) return fmtNum(n, 2);
    if (n >= 1) return fmtNum(n, 4);
    return n.toFixed(6);
  }

  function shortAddr(addr) {
    if (!addr || addr.length < 12) return addr || "";
    return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
  }

  function escHtml(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function dotClassFor(sym) {
    const k = (sym || "").toLowerCase();
    if (k === "bedrock") return "dot-bedrock";
    if (k === "megacap") return "dot-megacap";
    if (k === "compute") return "dot-compute";
    if (k === "elon") return "dot-elon";
    return "dot-hype";
  }

  function parseApiError(data, status) {
    if (!data) return `Request failed (${status})`;
    if (typeof data.detail === "string" && data.detail.trim()) return data.detail;
    if (Array.isArray(data.detail) && data.detail.length) {
      return data.detail
        .map((item) => {
          if (typeof item === "string") return item;
          const field = Array.isArray(item.loc) ? item.loc[item.loc.length - 1] : "";
          const msg = item.msg || "Invalid input";
          return field ? `${field}: ${msg}` : msg;
        })
        .join("; ");
    }
    if (typeof data.message === "string" && data.message.trim()) return data.message;
    return `Request failed (${status})`;
  }

  function toast(message, kind = "info") {
    const region = $("toastRegion");
    if (!region) return;
    const el = document.createElement("div");
    el.className = `toast ${kind === "ok" ? "is-ok" : kind === "err" ? "is-err" : ""}`;
    el.textContent = message;
    region.appendChild(el);
    setTimeout(() => {
      el.style.opacity = "0";
      el.style.transition = "opacity 220ms ease";
      setTimeout(() => el.remove(), 240);
    }, 3600);
  }

  // Smooth Kinetic Number Interpolation (Emil Kowalski ease-out)
  function animateMetric(elId, targetVal, formatter) {
    const el = $(elId);
    if (!el) return;
    const target = Number(targetVal);
    if (!Number.isFinite(target) || REDUCED_MOTION) {
      el.textContent = formatter(target);
      state.animatedNums[elId] = target;
      return;
    }
    const prev = state.animatedNums[elId];
    if (prev === undefined || Math.abs(prev - target) < 0.0001) {
      el.textContent = formatter(target);
      state.animatedNums[elId] = target;
      return;
    }
    const start = performance.now();
    const dur = 240;
    const from = prev;
    state.animatedNums[elId] = target;
    function step(now) {
      const t = Math.min(1, (now - start) / dur);
      const eased = 1 - Math.pow(1 - t, 3);
      const cur = from + (target - from) * eased;
      el.textContent = formatter(cur);
      if (t < 1) requestAnimationFrame(step);
      else el.textContent = formatter(target);
    }
    requestAnimationFrame(step);
  }

  // Spring-Sliding Active Thumb Positioning (Nav + All Recessed Pill Trays!)
  function syncSliderThumb(containerEl, thumbSelector, activeSelector) {
    if (!containerEl) return;
    const thumb = containerEl.querySelector(thumbSelector);
    const active = containerEl.querySelector(activeSelector);
    if (!thumb || !active) return;
    const left = active.offsetLeft;
    const width = active.offsetWidth;
    if (width <= 0) return;
    thumb.style.width = `${width}px`;
    thumb.style.transform = `translate3d(${left}px, 0, 0)`;
    thumb.classList.add("is-ready");
  }

  function syncAllThumbs() {
    syncSliderThumb($("primaryNav"), "#navSlider", ".nav-tab.is-active");
    syncSliderThumb($("slipTray"), ".tray-thumb", ".tray-btn.is-active");
    syncSliderThumb($("budgetTray"), ".tray-thumb", ".tray-btn.is-active");
    syncSliderThumb($("modeTray"), ".tray-thumb", ".tray-btn.is-active");
    syncSliderThumb($("loomViewTray"), ".tray-thumb", ".tray-btn.is-active");
    syncSliderThumb($("flowFilters"), ".tray-thumb", ".tray-btn.is-active");
  }

  // Sakuga 2-frame sheen pulse on action click
  function triggerImpactSheen(btn) {
    if (!btn || REDUCED_MOTION) return;
    btn.classList.remove("is-impact");
    void btn.offsetWidth;
    btn.classList.add("is-impact");
    setTimeout(() => btn.classList.remove("is-impact"), 300);
  }

  // 21st.dev Pointer-Tracking Radial Card Spotlight
  function bindCardSpotlight(containerEl) {
    if (!containerEl) return;
    containerEl.querySelectorAll(".alloc-card").forEach((card) => {
      card.addEventListener("pointermove", (e) => {
        const r = card.getBoundingClientRect();
        card.style.setProperty("--mx", `${e.clientX - r.left}px`);
        card.style.setProperty("--my", `${e.clientY - r.top}px`);
      });
    });
  }

  async function apiGet(path) {
    const res = await fetch(path);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(parseApiError(data, res.status));
    return data;
  }

  async function apiPost(path, payload) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(parseApiError(data, res.status));
    return data;
  }

  // =========================================================================
  // NAVIGATION
  // =========================================================================
  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.classList.toggle("is-active", btn.dataset.tab === tab);
    });
    document.querySelectorAll(".view-section").forEach((sec) => {
      sec.classList.toggle("is-active", sec.id === `view-${tab}`);
    });
    requestAnimationFrame(syncAllThumbs);
    if (tab === "flow") loadFlowFeed({ background: Boolean(state.flow) });
  }

  // =========================================================================
  // LIVING INTERACTIVE SVG LOOM (With Animated Luminous Flow Pulses!)
  // =========================================================================
  function highlightLoomSymbol(stageEl, side, sym, linkedCardsSelector) {
    if (!stageEl) return;
    const nodes = stageEl.querySelectorAll(".loom-node");
    const paths = stageEl.querySelectorAll(".loom-thread");
    const pulses = stageEl.querySelectorAll(".loom-pulse");

    if (!sym) {
      stageEl.classList.remove("has-hover");
      nodes.forEach((el) => el.classList.remove("is-lit"));
      paths.forEach((el) => el.classList.remove("is-lit"));
      pulses.forEach((el) => el.classList.remove("is-lit"));
      if (linkedCardsSelector) {
        document.querySelectorAll(linkedCardsSelector).forEach((c) => c.classList.remove("is-highlighted"));
      }
      return;
    }

    stageEl.classList.add("has-hover");
    const connected = new Set([sym]);
    paths.forEach((p) => {
      const hit = (side === "left" && p.dataset.from === sym) || (side === "right" && p.dataset.to === sym);
      p.classList.toggle("is-lit", hit);
      if (hit) {
        connected.add(p.dataset.from);
        connected.add(p.dataset.to);
      }
    });
    pulses.forEach((p) => {
      const hit = (side === "left" && p.dataset.from === sym) || (side === "right" && p.dataset.to === sym);
      p.classList.toggle("is-lit", hit);
    });
    nodes.forEach((n) => n.classList.toggle("is-lit", connected.has(n.dataset.sym)));
    if (linkedCardsSelector) {
      document.querySelectorAll(linkedCardsSelector).forEach((c) => {
        c.classList.toggle("is-highlighted", connected.has(c.dataset.sym));
      });
    }
  }

  function renderLoomSVG(containerEl, leftBaskets, rightTokens, captionLeft, captionRight, linkedCardsSelector = null) {
    if (!containerEl) return;
    const activeLeft = leftBaskets.filter((b) => b.weightPct > 0.05);
    const activeRight = rightTokens.filter((t) => t.sharePct > 0.05).slice(0, 10);

    if (!activeLeft.length || !activeRight.length) {
      containerEl.innerHTML = `<div class="loading-skeleton">Select at least one composite to weave underlying exposure.</div>`;
      return;
    }

    const width = 620;
    const padY = 14;
    const leftX = 8;
    const leftW = 152;
    const rightW = 194;
    const rightX = width - rightW - 8;

    const rowHeightRight = 30;
    const rightGap = 6;
    const totalRightH = activeRight.length * rowHeightRight + (activeRight.length - 1) * rightGap;
    const baseHeight = Math.max(264, totalRightH + padY * 2);

    const leftGap = 10;
    const availLeftH = baseHeight - padY * 2 - leftGap * Math.max(0, activeLeft.length - 1);
    const leftTotalW = activeLeft.reduce((s, b) => s + b.weightPct, 0) || 100;
    let curY = padY;
    const leftNodes = activeLeft.map((b) => {
      const h = Math.max(44, (b.weightPct / leftTotalW) * availLeftH);
      const node = { ...b, x: leftX, y: curY, w: leftW, h, cy: curY + h / 2 };
      curY += h + leftGap;
      return node;
    });
    const finalHeight = Math.max(baseHeight, curY - leftGap + padY);

    let ry = padY + Math.max(0, (finalHeight - padY * 2 - totalRightH) / 2);
    const rightNodes = activeRight.map((t) => {
      const node = { ...t, x: rightX, y: ry, w: rightW, h: rowHeightRight, cy: ry + rowHeightRight / 2 };
      ry += rowHeightRight + rightGap;
      return node;
    });

    const leftMap = Object.fromEntries(leftNodes.map((n) => [n.symbol, n]));

    const threads = [];
    rightNodes.forEach((rn) => {
      (rn.sources || []).forEach((src) => {
        const ln = leftMap[src.composite];
        if (!ln || src.sharePct <= 0) return;
        const x1 = ln.x + ln.w;
        const y1 = ln.cy;
        const x2 = rn.x;
        const y2 = rn.cy;
        const midX = (x1 + x2) / 2;
        const strokeW = Math.max(1.4, Math.min(8.5, src.sharePct * 0.34));
        threads.push({
          from: ln.symbol,
          to: rn.symbol,
          isOverlap: Boolean(rn.isOverlap),
          strokeW,
          d: `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`,
        });
      });
    });

    threads.sort((a, b) => Number(a.isOverlap) - Number(b.isOverlap));

    const threadSvg = threads
      .map((t) => {
        const color = t.isOverlap ? "#ff826d" : "#8fa7cc";
        const opacity = t.isOverlap ? 0.5 : 0.22;
        return `<path class="loom-thread" data-from="${escHtml(t.from)}" data-to="${escHtml(t.to)}" d="${t.d}" stroke="${color}" stroke-opacity="${opacity}" stroke-width="${t.strokeW.toFixed(2)}" />`;
      })
      .join("");

    // Luminous flowing silk pulses along each thread (Sakuga VFX inspired)
    const pulseSvg = threads
      .map((t, idx) => {
        const color = t.isOverlap ? "#ffc1b5" : "rgba(186,214,255,0.68)";
        const delay = (-((idx * 0.57) % 3.2)).toFixed(2);
        const w = Math.max(1.3, Math.min(3.2, t.strokeW * 0.48));
        return `<path class="loom-pulse ${t.isOverlap ? "is-overlap-pulse" : ""}" data-from="${escHtml(t.from)}" data-to="${escHtml(t.to)}" d="${t.d}" stroke="${color}" stroke-width="${w.toFixed(2)}" opacity="${t.isOverlap ? "0.82" : "0.38"}" style="animation-delay:${delay}s" />`;
      })
      .join("");

    const colorDotMap = { BEDROCK: "#45e3b0", MEGACAP: "#7da2ff", COMPUTE: "#a78bfa", ELON: "#38bdf8" };
    const leftSvg = leftNodes
      .map((n) => {
        const accent = colorDotMap[n.symbol] || "#45e3b0";
        const textTop = n.cy - 3;
        const textSub = n.cy + 12;
        return `
          <g class="loom-node" data-side="left" data-sym="${escHtml(n.symbol)}">
            <rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="8" fill="#0d131e" stroke="rgba(160,185,225,0.12)" />
            <rect x="${n.x + 1.5}" y="${n.y + 8}" width="2.5" height="${Math.max(14, n.h - 16)}" rx="1.25" fill="${accent}" fill-opacity="0.92" />
            <text x="${n.x + 12}" y="${textTop}" fill="#f2f6fb" font-family="Sora, Manrope, sans-serif" font-size="11.5" font-weight="600">${escHtml(n.symbol)}</text>
            <text x="${n.x + n.w - 10}" y="${textTop}" text-anchor="end" fill="#45e3b0" font-family="JetBrains Mono, monospace" font-size="10.8" font-weight="500">${n.weightPct.toFixed(0)}%</text>
            <text x="${n.x + 12}" y="${textSub}" fill="#7c8da6" font-family="JetBrains Mono, monospace" font-size="9.4">${escHtml(n.subLabel || "")}</text>
          </g>
        `;
      })
      .join("");

    const rightSvg = rightNodes
      .map((n) => {
        const stroke = n.isOverlap ? "rgba(255,127,107,0.48)" : "rgba(160,185,225,0.11)";
        const fill = n.isOverlap ? "rgba(255,127,107,0.09)" : "#0d131e";
        const pctColor = n.isOverlap ? "#ff9280" : "#f2f6fb";
        const badge = n.isOverlap ? ` · ×${n.sourceCount || n.sources.length}` : "";
        return `
          <g class="loom-node" data-side="right" data-sym="${escHtml(n.symbol)}">
            <rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="7" fill="${fill}" stroke="${stroke}" />
            <text x="${n.x + 10}" y="${n.y + 13.5}" fill="#f2f6fb" font-family="Manrope, sans-serif" font-size="11" font-weight="600">${escHtml(n.symbol)}</text>
            <text x="${n.x + n.w - 10}" y="${n.y + 13.5}" text-anchor="end" fill="${pctColor}" font-family="JetBrains Mono, monospace" font-size="10.6" font-weight="500">${n.sharePct.toFixed(1)}%</text>
            <text x="${n.x + 10}" y="${n.y + 24.5}" fill="${n.isOverlap ? "#ff9280" : "#7c8da6"}" font-family="JetBrains Mono, monospace" font-size="9.1">${escHtml(fmtUsd(n.usd))}${escHtml(badge)}</text>
          </g>
        `;
      })
      .join("");

    containerEl.innerHTML = `
      <svg class="loom-svg" viewBox="0 0 ${width} ${finalHeight}" role="img" aria-label="Look-through composite overlap diagram">
        <g class="loom-threads">${threadSvg}</g>
        <g class="loom-pulses">${pulseSvg}</g>
        <g class="loom-left">${leftSvg}</g>
        <g class="loom-right">${rightSvg}</g>
      </svg>
      <div class="loom-caption-bar">
        <span>${escHtml(captionLeft)}</span>
        <span>${escHtml(captionRight)}</span>
      </div>
    `;

    containerEl.querySelectorAll(".loom-node").forEach((node) => {
      node.addEventListener("mouseenter", () => {
        highlightLoomSymbol(containerEl, node.dataset.side, node.dataset.sym, linkedCardsSelector);
      });
      node.addEventListener("mouseleave", () => {
        highlightLoomSymbol(containerEl, null, null, linkedCardsSelector);
      });
    });
  }

  function renderMobileLoomList(listEl, rightTokens) {
    if (!listEl) return;
    const activeRight = (rightTokens || []).filter((t) => Number(t.sharePct || 0) > 0.05).slice(0, 10);
    if (!activeRight.length) {
      listEl.innerHTML = "";
      return;
    }
    listEl.innerHTML = activeRight
      .map((t) => {
        const srcs = (t.sources || []).map((s) => `${s.composite} ${Number(s.sharePct || 0).toFixed(0)}%`).join(" · ");
        const usdVal = t.usd !== undefined ? t.usd : t.totalUsd || 0;
        return `
          <div class="loom-mobile-row ${t.isOverlap ? "is-overlap" : ""}">
            <div class="loom-mobile-left">
              <div class="loom-mobile-sym">
                <span>${escHtml(t.symbol)}</span>
                ${t.isOverlap ? `<span class="tag tag-overlap">×${t.sourceCount || (t.sources || []).length}</span>` : ""}
              </div>
              <div class="loom-mobile-src">${escHtml(srcs)}</div>
            </div>
            <div class="loom-mobile-right">
              <div class="loom-mobile-pct ${t.isOverlap ? "overlap-text" : ""}">${Number(t.sharePct || 0).toFixed(1)}%</div>
              <div class="loom-mobile-usd">${fmtUsd(usdVal)}</div>
            </div>
          </div>`;
      })
      .join("");
  }

  // =========================================================================
  // OVERVIEW & MIX PLANNER (Clean Wallet Separation + Before/After Impact)
  // =========================================================================
  function getActiveRebalanceContext() {
    if (state.rebalanceSource === "inspected" && state.inspectedWalletData && state.inspectedWalletData.positionCount > 0) {
      const addr = state.inspectedWalletData.wallet;
      const isOwn = Boolean(state.connectedWallet && state.connectedWallet.toLowerCase() === addr.toLowerCase());
      return { address: addr, data: state.inspectedWalletData, isOwn };
    }
    if (state.rebalanceSource === "own" && state.connectedWallet && state.ownWalletData && state.ownWalletData.positionCount > 0) {
      return { address: state.connectedWallet, data: state.ownWalletData, isOwn: true };
    }
    return null;
  }

  async function loadOverview() {
    try {
      const ov = await apiGet("/api/overview");
      state.overview = ov;

      if ($("blockDisplay")) $("blockDisplay").textContent = `#${Number(ov.registry.blockNumber).toLocaleString("en-US")}`;
      if ($("chainDot")) $("chainDot").classList.toggle("is-warn", !ov.registry.verifiedOnChain);
      if ($("footerRegistryProof")) {
        $("footerRegistryProof").textContent = `Registry ${shortAddr(ov.registry.registry)} · ${ov.ecosystem.totalComposites} Composites · No custom contracts`;
      }

      const mh = ov.marketHours;
      if ($("marketHoursInline")) $("marketHoursInline").textContent = `${mh.label} (${mh.nyTime})`;
      if ($("metricMarketStatus")) {
        $("metricMarketStatus").textContent = mh.isRegularOpen ? "Open" : mh.status === "extended" ? "Extended" : "Closed";
        $("metricMarketStatus").className = `ledger-value ${mh.isRegularOpen ? "loom-text" : "cobalt-text"}`;
      }
      if ($("metricMarketTime")) $("metricMarketTime").textContent = mh.nyTime;

      const curActiveSyms = state.plan
        ? new Set((state.plan.allocations || []).filter((a) => a.allocationHype > 0).map((a) => a.symbol))
        : null;
      renderPairwiseCompactChips(ov.pairwiseOverlap || [], curActiveSyms);
      renderPublicWalletChips(ov.publicWallets || []);
    } catch (err) {
      toast(`Could not load Elysium overview: ${err.message}`, "err");
    }
  }

  function renderPairwiseCompactChips(pairs, activeSymbols = null) {
    const el = $("pairwiseCompactChips");
    if (!el) return;
    const relevant = activeSymbols
      ? (pairs || []).filter((p) => Array.isArray(p.pair) && activeSymbols.has(p.pair[0]) && activeSymbols.has(p.pair[1]))
      : pairs || [];
    if (!relevant.length) {
      el.innerHTML = `<span class="tag tag-safe">None in active split (0% overlap)</span>`;
      return;
    }
    el.innerHTML = relevant
      .flatMap((p) =>
        (p.sharedTokens || []).map(
          (t) => `<span class="tag tag-overlap" title="${escHtml(p.pair[0])} (${t.weightInA.toFixed(0)}%) &amp; ${escHtml(p.pair[1])} (${t.weightInB.toFixed(0)}%)">${escHtml(t.symbol)}: ${escHtml(p.pair[0])} + ${escHtml(p.pair[1])}</span>`
        )
      )
      .join("");
  }

  function renderPublicWalletChips(wallets) {
    const container = $("publicWalletChips");
    const wrap = $("publicWalletShortcuts");
    if (!container || !wrap) return;
    if (!wallets.length) {
      wrap.classList.add("is-hidden");
      return;
    }
    wrap.classList.remove("is-hidden");
    container.innerHTML = wallets
      .map(
        (w) => `
        <button type="button" class="shortcut-chip" data-addr="${escHtml(w.address)}" title="Inspect ${escHtml(w.address)} read-only">
          ${escHtml(w.label)} · ${escHtml(w.short)}
        </button>`
      )
      .join("");

    container.querySelectorAll(".shortcut-chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        const addr = btn.dataset.addr;
        if ($("walletAddressInput")) $("walletAddressInput").value = addr;
        const isOwn = Boolean(state.connectedWallet && state.connectedWallet.toLowerCase() === addr.toLowerCase());
        inspectWalletAddress(addr, isOwn);
      });
    });
  }

  function updateWalletRebalanceRibbon() {
    const ribbon = $("walletRebalanceRibbon");
    const clearBtn = $("clearRebalanceBtn");
    if (!ribbon) return;
    const ctx = getActiveRebalanceContext();
    if (!ctx) {
      ribbon.classList.add("is-hidden");
      if ($("beforeAfterCard")) $("beforeAfterCard").classList.add("is-hidden");
      return;
    }
    ribbon.classList.remove("is-hidden");
    $("rebalanceBadge").textContent = ctx.isOwn ? "Your Wallet" : "Read-Only Reference";
    $("rebalanceRibbonText").textContent = `Optimize this ${state.budgetHype} HYPE split on top of ${shortAddr(ctx.address)} (${fmtUsd(ctx.data.totalPortfolioUsd)} held).`;
    if (clearBtn) clearBtn.classList.toggle("is-hidden", ctx.isOwn);
  }

  function renderBeforeAfterCard(plan) {
    const card = $("beforeAfterCard");
    if (!card) return;
    const ew = plan && plan.existingWallet;
    const comb = plan && plan.combinedExposure;
    if (!ew || !comb || !state.includeExistingInPlan) {
      card.classList.add("is-hidden");
      return;
    }
    card.classList.remove("is-hidden");
    const ctx = getActiveRebalanceContext();
    const roleTag = ctx && ctx.isOwn ? "Your Wallet" : "Read-Only Reference";
    if ($("baWalletLabel")) $("baWalletLabel").textContent = `${roleTag} · ${shortAddr(ew.wallet)}`;

    // 1. Total Portfolio
    const beforeUsd = Number(ew.existingUsd || 0);
    const afterUsd = Number(comb.totalUsd || beforeUsd + Number(plan.budgetUsd || 0));
    const addedUsd = Math.max(0, afterUsd - beforeUsd);
    if ($("baTotalVal")) $("baTotalVal").textContent = `${fmtUsd(beforeUsd)} → ${fmtUsd(afterUsd)}`;
    if ($("baTotalDelta")) {
      $("baTotalDelta").textContent = `+${fmtUsd(addedUsd)} (${fmtHype(plan.budgetHype, 2)} HYPE added)`;
      $("baTotalDelta").className = "ba-delta";
    }

    // 2. Hidden Overlap
    const beforeOv = Number(ew.beforeOverlapSharePct || 0);
    const afterOv = Number(comb.overlapSharePct || 0);
    const dOv = afterOv - beforeOv;
    if ($("baOverlapVal")) $("baOverlapVal").textContent = `${beforeOv.toFixed(1)}% → ${afterOv.toFixed(1)}%`;
    if ($("baOverlapDelta")) {
      const sign = dOv > 0.05 ? "+" : "";
      $("baOverlapDelta").textContent = Math.abs(dOv) < 0.05 ? "Unchanged" : `${sign}${dOv.toFixed(1)} pts`;
      $("baOverlapDelta").className = `ba-delta ${dOv < -0.05 ? "is-good" : dOv > 0.05 ? "is-bad" : ""}`;
    }

    // 3. Concentration (HHI)
    const beforeHhi = Number(ew.beforeHhi || 0);
    const afterHhi = Number(comb.hhi || 0);
    const dHhi = afterHhi - beforeHhi;
    if ($("baHhiVal")) $("baHhiVal").textContent = `${beforeHhi.toFixed(0)} → ${afterHhi.toFixed(0)}`;
    if ($("baHhiDelta")) {
      const sign = dHhi > 0.5 ? "+" : "";
      $("baHhiDelta").textContent =
        Math.abs(dHhi) < 0.5
          ? "Unchanged"
          : `${sign}${dHhi.toFixed(0)} (${dHhi < 0 ? "more diversified" : "more concentrated"})`;
      $("baHhiDelta").className = `ba-delta ${dHhi < -0.5 ? "is-good" : dHhi > 0.5 ? "is-bad" : ""}`;
    }

    // 4. Top Single Asset
    const bTopSym = ew.beforeMaxSingleSymbol || "-";
    const bTopPct = Number(ew.beforeMaxSinglePct || 0);
    const aTopSym = comb.maxSingleSymbol || "-";
    const aTopPct = Number(comb.maxSinglePct || 0);
    const dTop = aTopPct - bTopPct;
    if ($("baTopVal")) $("baTopVal").textContent = `${bTopSym} ${bTopPct.toFixed(1)}% → ${aTopSym} ${aTopPct.toFixed(1)}%`;
    if ($("baTopDelta")) {
      const sign = dTop > 0.05 ? "+" : "";
      $("baTopDelta").textContent = Math.abs(dTop) < 0.05 ? "Same peak concentration" : `${sign}${dTop.toFixed(1)} pts max weight`;
      $("baTopDelta").className = `ba-delta ${dTop < -0.05 ? "is-good" : dTop > 0.05 ? "is-bad" : ""}`;
    }
  }

  function computePlanLocally() {
    if (!state.overview || !state.overview.flagships || !state.overview.flagships.length) return null;
    const flagships = [...state.overview.flagships];
    const order = ["BEDROCK", "MEGACAP", "COMPUTE", "ELON"];
    flagships.sort((a, b) => (order.indexOf(a.symbol) === -1 ? 99 : order.indexOf(a.symbol)) - (order.indexOf(b.symbol) === -1 ? 99 : order.indexOf(b.symbol)));
    const bySym = Object.fromEntries(flagships.map((f) => [f.symbol, f]));
    const syms = flagships.map((f) => f.symbol);
    const hypeUsd = Number(state.overview.hypeUsd || 0);
    const budgetHype = Math.max(0.01, Number(state.budgetHype || 10));
    const budgetUsd = budgetHype * hypeUsd;

    const existingUsdByTok = {};
    const existingSrcByTok = {};
    let existingTotalUsd = 0;
    const ctx = getActiveRebalanceContext();
    const useExisting = Boolean(state.includeExistingInPlan && ctx);
    if (useExisting) {
      existingTotalUsd = Number(ctx.data.totalPortfolioUsd || 0);
      (ctx.data.underlying || []).forEach((u) => {
        existingUsdByTok[u.symbol] = (existingUsdByTok[u.symbol] || 0) + Number(u.usd || 0);
        if (!existingSrcByTok[u.symbol]) existingSrcByTok[u.symbol] = {};
        (u.sources || []).forEach((s) => {
          existingSrcByTok[u.symbol][s.composite] = (existingSrcByTok[u.symbol][s.composite] || 0) + Number(s.usd || 0);
        });
      });
    }

    const isEq = (s) => (s || "").startsWith("EQ") || ((s || "").startsWith("w") && (s || "").endsWith("x") && s.length >= 4);

    function evalWeights(wMap) {
      const comb = { ...existingUsdByTok };
      const combBaskets = {};
      Object.entries(existingSrcByTok).forEach(([tok, m]) => {
        combBaskets[tok] = new Set(Object.keys(m));
      });
      const newBaskets = {};
      const newUsd = {};
      const tot = existingTotalUsd + budgetUsd;
      syms.forEach((sym) => {
        const w = wMap[sym] || 0;
        if (w <= 1e-6) return;
        const allocUsd = budgetUsd * w;
        (bySym[sym].legs || []).forEach((l) => {
          const part = allocUsd * (l.weightPct / 100);
          comb[l.symbol] = (comb[l.symbol] || 0) + part;
          newUsd[l.symbol] = (newUsd[l.symbol] || 0) + part;
          newBaskets[l.symbol] = (newBaskets[l.symbol] || 0) + 1;
          if (!combBaskets[l.symbol]) combBaskets[l.symbol] = new Set();
          combBaskets[l.symbol].add(sym);
        });
      });
      let hhi = 0;
      let cryptoPct = 0;
      let equityPct = 0;
      let overlapPct = 0;
      let newOverlapPct = 0;
      Object.entries(comb).forEach(([tok, u]) => {
        const pct = tot > 0 ? (u / tot) * 100 : 0;
        hhi += pct * pct;
        if (combBaskets[tok] && combBaskets[tok].size >= 2) overlapPct += pct;
        if (isEq(tok)) equityPct += pct;
        else cryptoPct += pct;
      });
      Object.entries(newUsd).forEach(([tok, u]) => {
        if ((newBaskets[tok] || 0) >= 2 && budgetUsd > 0) {
          newOverlapPct += (u / budgetUsd) * 100;
        }
      });
      return { hhi, cryptoPct, equityPct, overlapPct, newOverlapPct };
    }

    let chosen = {};
    if (state.mode === "custom") {
      const rawSum = syms.reduce((acc, s) => acc + Math.max(0, Number(state.customWeights[s] || 0)), 0);
      syms.forEach((s) => {
        chosen[s] = rawSum > 0 ? Math.max(0, Number(state.customWeights[s] || 0)) / rawSum : 1 / syms.length;
      });
    } else if (syms.length === 4) {
      let bestScore = Infinity;
      let bestW = Object.fromEntries(syms.map((s) => [s, 0.25]));
      const steps = 20;
      for (let i = 0; i <= steps; i++) {
        for (let j = 0; j <= steps - i; j++) {
          for (let k = 0; k <= steps - i - j; k++) {
            const m = steps - i - j - k;
            const cand = { [syms[0]]: i / steps, [syms[1]]: j / steps, [syms[2]]: k / steps, [syms[3]]: m / steps };
            const st = evalWeights(cand);
            let penalty = 0;
            if (state.mode === "anti_overlap") penalty = st.newOverlapPct * 35.0 + st.overlapPct * 12.0;
            else if (state.mode === "max_diversity") penalty = 0;
            else if (state.mode === "balanced") penalty = Math.pow(st.cryptoPct - 50, 2) * 2.0 + st.newOverlapPct * 18.0;
            else if (state.mode === "crypto_core") {
              if (st.cryptoPct < 60) penalty = Math.pow(60 - st.cryptoPct, 2) * 3.0;
              penalty += st.newOverlapPct * 14.0;
            } else if (state.mode === "ai_tech" && st.equityPct < 85) {
              penalty = Math.pow(85 - st.equityPct, 2) * 3.0;
            }
            const dust = Object.values(cand).filter((v) => v > 0 && v < 0.1).length * 18;
            const score = st.hhi + penalty + dust;
            if (score < bestScore) {
              bestScore = score;
              bestW = cand;
            }
          }
        }
      }
      chosen = bestW;
    } else {
      chosen = Object.fromEntries(syms.map((s) => [s, 1 / syms.length]));
    }

    function decompose(wMap) {
      const tokUsd = {};
      const tokSrc = {};
      syms.forEach((sym) => {
        const w = wMap[sym] || 0;
        if (w <= 1e-6) return;
        const bUsd = budgetUsd * w;
        (bySym[sym].legs || []).forEach((l) => {
          const part = bUsd * (l.weightPct / 100);
          tokUsd[l.symbol] = (tokUsd[l.symbol] || 0) + part;
          if (!tokSrc[l.symbol]) tokSrc[l.symbol] = [];
          tokSrc[l.symbol].push({ composite: sym, usd: Number(part.toFixed(2)), sharePct: budgetUsd > 0 ? Number(((part / budgetUsd) * 100).toFixed(2)) : 0 });
        });
      });
      let hhi = 0;
      let ovPct = 0;
      let ovCount = 0;
      let cryptoPct = 0;
      let equityPct = 0;
      const underlying = Object.entries(tokUsd)
        .sort((a, b) => b[1] - a[1])
        .map(([tok, u]) => {
          const sharePct = budgetUsd > 0 ? (u / budgetUsd) * 100 : 0;
          hhi += sharePct * sharePct;
          if (isEq(tok)) equityPct += sharePct;
          else cryptoPct += sharePct;
          const srcs = (tokSrc[tok] || []).sort((a, b) => b.sharePct - a.sharePct);
          const isOverlap = srcs.length >= 2;
          if (isOverlap) {
            ovPct += sharePct;
            ovCount += 1;
          }
          return {
            symbol: tok,
            usd: Number(u.toFixed(2)),
            sharePct: Number(sharePct.toFixed(2)),
            isOverlap,
            sourceCount: srcs.length,
            sources: srcs,
          };
        });
      const top = underlying[0] || { symbol: "-", sharePct: 0 };
      return {
        underlying,
        uniqueAssets: underlying.length,
        hhi: Number(hhi.toFixed(1)),
        effectiveAssets: hhi > 0 ? Number((10000 / hhi).toFixed(2)) : 0,
        maxSingleSymbol: top.symbol,
        maxSinglePct: top.sharePct,
        overlapCount: ovCount,
        overlapSharePct: Number(ovPct.toFixed(2)),
        classBreakdown: {
          "Crypto / Elysium": Number(cryptoPct.toFixed(1)),
          "US Equity / Private Tech": Number(equityPct.toFixed(1)),
        },
      };
    }

    const naive = decompose(Object.fromEntries(syms.map((s) => [s, 1 / syms.length])));
    const planned = decompose(chosen);

    // Combined portfolio metrics (existing + new)
    const combTotal = existingTotalUsd + budgetUsd;
    const combMap = {};
    Object.entries(existingSrcByTok).forEach(([tok, bMap]) => {
      combMap[tok] = { symbol: tok, existingUsd: existingUsdByTok[tok] || 0, addedUsd: 0, baskets: { ...bMap } };
    });
    syms.forEach((sym) => {
      const w = chosen[sym] || 0;
      if (w <= 1e-6) return;
      const allocUsd = budgetUsd * w;
      (bySym[sym].legs || []).forEach((l) => {
        const part = allocUsd * (l.weightPct / 100);
        if (!combMap[l.symbol]) combMap[l.symbol] = { symbol: l.symbol, existingUsd: 0, addedUsd: 0, baskets: {} };
        combMap[l.symbol].addedUsd += part;
        combMap[l.symbol].baskets[sym] = (combMap[l.symbol].baskets[sym] || 0) + part;
      });
    });
    let combHhi = 0;
    let combOvPct = 0;
    let combOvCount = 0;
    const combBasketTotals = {};
    const combUnderlying = Object.values(combMap)
      .sort((a, b) => b.existingUsd + b.addedUsd - (a.existingUsd + a.addedUsd))
      .map((row) => {
        const totU = row.existingUsd + row.addedUsd;
        const pct = combTotal > 0 ? (totU / combTotal) * 100 : 0;
        combHhi += pct * pct;
        const srcs = Object.entries(row.baskets)
          .filter(([, u]) => u > 1e-6)
          .sort((a, b) => b[1] - a[1])
          .map(([bSym, bUsd]) => {
            combBasketTotals[bSym] = (combBasketTotals[bSym] || 0) + bUsd;
            return { composite: bSym, usd: Number(bUsd.toFixed(2)), sharePct: combTotal > 0 ? Number(((bUsd / combTotal) * 100).toFixed(2)) : 0 };
          });
        const isOv = srcs.length >= 2;
        if (isOv) {
          combOvPct += pct;
          combOvCount += 1;
        }
        return {
          symbol: row.symbol,
          existingUsd: Number(row.existingUsd.toFixed(2)),
          addedUsd: Number(row.addedUsd.toFixed(2)),
          usd: Number(totU.toFixed(2)),
          totalUsd: Number(totU.toFixed(2)),
          sharePct: Number(pct.toFixed(2)),
          isOverlap: isOv,
          sourceCount: srcs.length,
          sources: srcs,
        };
      });
    const combTop = combUnderlying[0] || { symbol: "-", sharePct: 0 };
    const combBaskets = Object.entries(combBasketTotals)
      .sort((a, b) => b[1] - a[1])
      .map(([bSym, bUsd]) => ({
        symbol: bSym,
        usd: Number(bUsd.toFixed(2)),
        weightPct: combTotal > 0 ? Number(((bUsd / combTotal) * 100).toFixed(1)) : 0,
      }));

    const sizeWarnings = [];
    const allocations = syms.map((sym) => {
      const comp = bySym[sym];
      const w = chosen[sym] || 0;
      const allocHype = budgetHype * w;
      const allocUsd = budgetUsd * w;
      const estShares = comp.navHype > 0 && allocHype > 0 ? allocHype / comp.navHype : 0;
      const prem = comp.premiumBps;
      const depth = comp.depthHype || 0;
      let sizeWarning = null;
      if (allocHype >= 15) {
        sizeWarning = `${sym} (${allocHype.toFixed(1)} HYPE) is large for underlying leg liquidity — expect higher price impact; consider >= 2.5%–5% slippage or smaller tranches.`;
        sizeWarnings.push(sizeWarning);
      }
      let routeRec = "Zap In (Official CompositeZapV3)";
      if (allocHype <= 0) routeRec = "Skip (0%)";
      else if (prem !== null && prem !== undefined && prem <= 20 && depth >= Math.max(1, allocHype * 0.8)) {
        routeRec = "Uniswap v4 Pool (or Zap In)";
      }
      return {
        symbol: sym,
        name: comp.name,
        address: comp.address,
        weightPct: Number((w * 100).toFixed(1)),
        allocationHype: Number(allocHype.toFixed(6)),
        allocationUsd: Number(allocUsd.toFixed(4)),
        navHype: comp.navHype,
        navUsd: comp.navUsd,
        estimatedShares: Number(estShares.toFixed(6)),
        premiumBps: prem,
        depthHype: depth,
        hasEquityLegs: comp.hasEquityLegs,
        routeRecommendation: routeRec,
        sizeWarning,
        montraUrl: comp.montraUrl,
      };
    });

    const topExisting = useExisting && ctx.data.underlying && ctx.data.underlying[0] ? ctx.data.underlying[0] : { symbol: "-", sharePct: 0 };
    return {
      mode: state.mode,
      budgetHype: Number(budgetHype.toFixed(6)),
      budgetUsd: Number(budgetUsd.toFixed(4)),
      hypeUsd,
      slippageBps: state.slippageBps,
      existingWallet: useExisting
        ? {
            wallet: ctx.address,
            existingUsd: existingTotalUsd,
            beforeHhi: ctx.data.hhi,
            beforeEffectiveAssets: ctx.data.effectiveAssets,
            beforeOverlapCount: ctx.data.overlapCount,
            beforeOverlapSharePct: ctx.data.overlapSharePct,
            beforeMaxSingleSymbol: topExisting.symbol,
            beforeMaxSinglePct: topExisting.sharePct,
          }
        : null,
      sizeWarnings,
      allocations,
      plannedExposure: planned,
      combinedExposure: {
        totalUsd: Number(combTotal.toFixed(2)),
        hhi: Number(combHhi.toFixed(1)),
        effectiveAssets: combHhi > 0 ? Number((10000 / combHhi).toFixed(2)) : 0,
        overlapCount: combOvCount,
        overlapSharePct: Number(combOvPct.toFixed(2)),
        maxSingleSymbol: combTop.symbol,
        maxSinglePct: combTop.sharePct,
        baskets: combBaskets,
        underlying: combUnderlying,
      },
      comparisonVsNaive: {
        naiveHhi: naive.hhi,
        plannedHhi: planned.hhi,
        naiveOverlapSharePct: naive.overlapSharePct,
        plannedOverlapSharePct: planned.overlapSharePct,
        naiveMaxSingleSymbol: naive.maxSingleSymbol,
        naiveMaxSinglePct: naive.maxSinglePct,
        plannedMaxSingleSymbol: planned.maxSingleSymbol,
        plannedMaxSinglePct: planned.maxSinglePct,
      },
    };
  }

  async function loadMixPlan() {
    if (!state.budgetValid) return state.plan;
    const reqId = ++state.mixPlanRequestId;
    const localPlan = computePlanLocally();
    if (localPlan) {
      state.plan = localPlan;
      renderMixPlan(localPlan);
    }

    const ctx = getActiveRebalanceContext();
    const useWallet = state.includeExistingInPlan && ctx ? ctx.address : null;

    try {
      const plan = await apiPost("/api/plan", {
        budgetHype: Math.max(0.01, Number(state.budgetHype || 10)),
        mode: state.mode,
        customWeights: state.mode === "custom" ? state.customWeights : null,
        walletAddress: useWallet,
        slippageBps: state.slippageBps,
      });
      // Discard out-of-order stale /api/plan responses (e.g. rapid 25 -> 1 HYPE click)
      if (reqId !== state.mixPlanRequestId || !state.budgetValid) return state.plan;
      state.plan = plan;
      renderMixPlan(plan);
      return plan;
    } catch (err) {
      if (reqId !== state.mixPlanRequestId) return state.plan;
      if (!localPlan) toast(`Mix Planner error: ${err.message}`, "err");
      return state.plan;
    }
  }

  function renderMixLoomDiagram(plan) {
    const hasWallet = Boolean(plan.existingWallet && plan.combinedExposure && state.includeExistingInPlan);
    const tray = $("loomViewTray");
    if (tray) {
      tray.classList.toggle("is-hidden", !hasWallet);
      if (!hasWallet && state.loomView !== "new") {
        state.loomView = "new";
        tray.querySelectorAll("[data-lview]").forEach((b) => b.classList.toggle("is-active", b.dataset.lview === "new"));
      }
      if (hasWallet) requestAnimationFrame(syncAllThumbs);
    }

    const showCombined = hasWallet && state.loomView === "combined";
    const exp = plan.plannedExposure;
    const comb = plan.combinedExposure;
    const activeCount = plan.allocations.filter((a) => a.allocationHype > 0).length;

    if (showCombined) {
      const leftBaskets = (comb.baskets || []).map((b) => ({
        symbol: b.symbol,
        weightPct: b.weightPct,
        subLabel: fmtUsd(b.usd),
      }));
      renderLoomSVG(
        $("mixLoomStage"),
        leftBaskets,
        comb.underlying || [],
        `Combined portfolio · ${fmtUsd(comb.totalUsd)}`,
        `Post-split HHI ${Number(comb.hhi || 0).toFixed(0)} · ${Number(comb.overlapSharePct || 0).toFixed(1)}% overlap`,
        "#allocCardsList .alloc-card"
      );
      renderMobileLoomList($("mixLoomMobileList"), comb.underlying || []);
    } else {
      const leftBaskets = plan.allocations.map((a) => ({
        symbol: a.symbol,
        weightPct: a.weightPct,
        subLabel: `${fmtHype(a.allocationHype, 2)} HYPE`,
      }));
      const captionLeft = hasWallet
        ? `New ${fmtHype(plan.budgetHype, 2)} HYPE split (rebalancing ${shortAddr(plan.existingWallet.wallet)})`
        : `${fmtHype(plan.budgetHype, 2)} HYPE woven across ${activeCount} flagship${activeCount === 1 ? "" : "s"}`;
      renderLoomSVG($("mixLoomStage"), leftBaskets, exp.underlying, captionLeft, "Coral = overlapping leg", "#allocCardsList .alloc-card");
      renderMobileLoomList($("mixLoomMobileList"), exp.underlying);
    }

    // Only highlight Shared Stock Pairs where BOTH baskets are active in the displayed view!
    if (state.overview && state.overview.pairwiseOverlap) {
      const activeSyms = showCombined
        ? new Set((comb.baskets || []).filter((b) => Number(b.weightPct || 0) > 0.05).map((b) => b.symbol))
        : new Set((plan.allocations || []).filter((a) => Number(a.allocationHype || 0) > 0).map((a) => a.symbol));
      renderPairwiseCompactChips(state.overview.pairwiseOverlap, activeSyms);
    }
  }

  function renderMixPlan(plan) {
    animateMetric("metricPlannedBudget", plan.budgetHype, (v) => `${fmtHype(v, 2)} HYPE`);
    if ($("metricPlannedUsd")) $("metricPlannedUsd").textContent = `${fmtUsd(plan.budgetUsd)} · @ ${fmtUsd(plan.hypeUsd)}/HYPE`;
    if ($("budgetUsdInline")) $("budgetUsdInline").textContent = `≈ ${fmtUsd(plan.budgetUsd)}`;

    const exp = plan.plannedExposure;
    const cmp = plan.comparisonVsNaive;
    animateMetric("metricOverlapPct", exp.overlapSharePct, (v) => `${v.toFixed(1)}%`);
    const deltaOv = cmp.naiveOverlapSharePct - exp.overlapSharePct;
    if ($("metricOverlapDelta")) {
      $("metricOverlapDelta").textContent =
        deltaOv > 0.1
          ? `-${deltaOv.toFixed(1)} pts vs naive equal (${cmp.naiveOverlapSharePct.toFixed(1)}%)`
          : `${exp.overlapCount} shared stock${exp.overlapCount === 1 ? "" : "s"}`;
    }

    animateMetric("metricEffectiveAssets", exp.effectiveAssets, (v) => `${v.toFixed(1)} / ${exp.uniqueAssets}`);
    if ($("metricMaxSingle")) {
      $("metricMaxSingle").textContent = `Top: ${exp.maxSingleSymbol} ${exp.maxSinglePct.toFixed(1)}% (vs ${cmp.naiveMaxSinglePct.toFixed(1)}% naive)`;
    }

    const cls = exp.classBreakdown || {};
    const cryptoPct = Number(cls["Crypto / Elysium"] || 0);
    const equityPct = Math.max(0, 100 - cryptoPct);
    if ($("macroCryptoLabel")) $("macroCryptoLabel").textContent = `Crypto ${cryptoPct.toFixed(0)}%`;
    if ($("macroEquityLabel")) $("macroEquityLabel").textContent = `US Equity & AI ${equityPct.toFixed(0)}%`;
    if ($("macroCryptoFill")) $("macroCryptoFill").style.width = `${cryptoPct}%`;
    if ($("macroEquityFill")) $("macroEquityFill").style.width = `${equityPct}%`;

    const hhiDelta = cmp.naiveHhi - exp.hhi;
    if ($("proofHhiText")) {
      $("proofHhiText").textContent =
        hhiDelta > 0.5
          ? `${exp.hhi.toFixed(0)} (-${hhiDelta.toFixed(0)} vs naive ${cmp.naiveHhi.toFixed(0)})`
          : `${exp.hhi.toFixed(0)} (naive equal: ${cmp.naiveHhi.toFixed(0)})`;
    }

    // Proactive large-allocation liquidity warnings
    const warnStack = $("sizeWarningsStack");
    if (warnStack) {
      const warns = plan.sizeWarnings || [];
      if (!warns.length) {
        warnStack.classList.add("is-hidden");
        warnStack.innerHTML = "";
      } else {
        warnStack.classList.remove("is-hidden");
        warnStack.innerHTML = warns
          .map((w) => `<div class="tx-inline-note is-warn"><span class="tx-note-dot"></span><span>${escHtml(w)}</span></div>`)
          .join("");
      }
    }

    const isCustom = state.mode === "custom";
    const activeCount = plan.allocations.filter((a) => a.allocationHype > 0).length;
    if ($("allocCustomSumNote")) {
      if (isCustom) {
        const rawSum = Object.values(state.customWeights).reduce((s, v) => s + Number(v || 0), 0);
        $("allocCustomSumNote").textContent = `Raw sum: ${rawSum}% (auto-normalized)`;
      } else {
        $("allocCustomSumNote").textContent = `${activeCount} active flagship${activeCount === 1 ? "" : "s"} · ${exp.overlapSharePct.toFixed(1)}% overlap`;
      }
    }

    const cardsEl = $("allocCardsList");
    if (!cardsEl) return;

    cardsEl.innerHTML = plan.allocations
      .map((a) => {
        const skipped = a.allocationHype <= 0;
        const clsTag = a.hasEquityLegs ? `<span class="tag">US Equity</span>` : `<span class="tag tag-safe">Crypto</span>`;
        const premTxt =
          a.premiumBps !== null && a.premiumBps !== undefined
            ? `Pool ${a.premiumBps >= 0 ? "+" : ""}${a.premiumBps.toFixed(0)} bps`
            : `Depth ${a.depthHype.toFixed(1)} HYPE`;

        const sliderHtml = isCustom
          ? `<div class="inline-slider-wrap">
               <input type="range" min="0" max="100" step="5" value="${state.customWeights[a.symbol] ?? 25}" data-sym="${escHtml(a.symbol)}" class="inline-custom-range" aria-label="${escHtml(a.symbol)} weight" />
             </div>`
          : `<div class="alloc-bar-track"><div class="alloc-bar-fill" style="width:${Math.min(100, a.weightPct)}%"></div></div>`;

        const belowMinLeg = Number(a.allocationHype || 0) < 0.001;
        const zapDisabled = !state.budgetValid || belowMinLeg;
        const zapTitle = !state.budgetValid
          ? "Enter a valid HYPE budget (min 0.01 HYPE)"
          : belowMinLeg
          ? "Below 0.001 HYPE per-composite minimum (Elysium gas is ~0.0004–0.0011 HYPE)"
          : `Zap ${fmtHype(a.allocationHype, 3)} HYPE into ${a.symbol}`;
        const actionBtns = skipped
          ? `<span class="mono-sm muted">0%</span>`
          : `<button type="button" class="btn-zap-pill zap-in-trigger"
                data-addr="${escHtml(a.address)}"
                data-sym="${escHtml(a.symbol)}"
                data-hype="${a.allocationHype}"
                title="${escHtml(zapTitle)}"${zapDisabled ? " disabled" : ""}>Zap In</button>
             <a href="${escHtml(a.montraUrl)}" target="_blank" rel="noopener noreferrer" class="btn-ghost-sm" title="Swap on official Montra Pool">Pool ↗</a>`;

        return `
          <div class="alloc-card ${skipped ? "is-skipped" : ""}" data-sym="${escHtml(a.symbol)}">
            <div class="alloc-card-top">
              <div class="alloc-ident">
                <span class="token-dot ${dotClassFor(a.symbol)}"></span>
                <span class="alloc-sym">${escHtml(a.symbol)}</span>
                <span class="alloc-pct">${a.weightPct.toFixed(0)}%</span>
                ${clsTag}
              </div>
              <div class="alloc-actions">${actionBtns}</div>
            </div>
            <div class="alloc-metrics-row">
              <span><strong>${fmtHype(a.allocationHype, 3)} HYPE</strong> · ${fmtUsd(a.allocationUsd)}</span>
              <span>${skipped ? "—" : `≈ ${fmtUnits(a.estimatedShares)} sh`}</span>
            </div>
            <div class="alloc-route-note">
              <span>${escHtml(a.routeRecommendation)}</span>
              <span class="mono-sm">${escHtml(premTxt)}</span>
            </div>
            ${sliderHtml}
          </div>`;
      })
      .join("");

    bindCardSpotlight(cardsEl);

    cardsEl.querySelectorAll(".alloc-card").forEach((card) => {
      card.addEventListener("mouseenter", () => {
        highlightLoomSymbol($("mixLoomStage"), "left", card.dataset.sym, "#allocCardsList .alloc-card");
      });
      card.addEventListener("mouseleave", () => {
        highlightLoomSymbol($("mixLoomStage"), null, null, "#allocCardsList .alloc-card");
      });
    });

    cardsEl.querySelectorAll(".zap-in-trigger").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!state.budgetValid || Number(btn.dataset.hype || 0) < 0.001) return;
        triggerImpactSheen(btn);
        openSingleZapInDrawer(btn.dataset.addr, btn.dataset.sym, Number(btn.dataset.hype), null, true);
      });
    });

    cardsEl.querySelectorAll(".inline-custom-range").forEach((slider) => {
      slider.addEventListener("input", () => {
        state.customWeights[slider.dataset.sym] = Number(slider.value);
        state.mixPlanRequestId += 1;
        const local = computePlanLocally();
        if (local) {
          state.plan = local;
          updateMixVisualsWithoutRebuildingSliders(local);
        }
      });
      slider.addEventListener("change", () => {
        if (state.budgetValid) loadMixPlan();
      });
    });

    const zapEligibleCount = plan.allocations.filter((a) => Number(a.allocationHype || 0) >= 0.001).length;
    if ($("batchSummaryLine")) {
      $("batchSummaryLine").textContent = `${activeCount} basket${activeCount === 1 ? "" : "s"} · ${fmtHype(plan.budgetHype, 2)} HYPE (${fmtUsd(plan.budgetUsd)})`;
    }
    if ($("zapAllBtn")) $("zapAllBtn").disabled = !state.budgetValid || zapEligibleCount === 0;
    if ($("zapAllBtnLabel")) $("zapAllBtnLabel").textContent = zapEligibleCount > 1 ? `Zap full split (${state.batchExecMode === "sequential" ? zapEligibleCount : 1} tx)` : "Zap basket";

    renderMixLoomDiagram(plan);
    updateWalletRebalanceRibbon();
    renderBeforeAfterCard(plan);
  }

  function updateMixVisualsWithoutRebuildingSliders(plan) {
    const exp = plan.plannedExposure;
    animateMetric("metricOverlapPct", exp.overlapSharePct, (v) => `${v.toFixed(1)}%`);
    animateMetric("metricEffectiveAssets", exp.effectiveAssets, (v) => `${v.toFixed(1)} / ${exp.uniqueAssets}`);
    if ($("metricMaxSingle")) $("metricMaxSingle").textContent = `Top: ${exp.maxSingleSymbol} ${exp.maxSinglePct.toFixed(1)}%`;
    const rawSum = Object.values(state.customWeights).reduce((s, v) => s + Number(v || 0), 0);
    if ($("allocCustomSumNote")) $("allocCustomSumNote").textContent = `Raw sum: ${rawSum}% (auto-normalized)`;

    const cls = exp.classBreakdown || {};
    const cryptoPct = Number(cls["Crypto / Elysium"] || 0);
    const equityPct = Math.max(0, 100 - cryptoPct);
    if ($("macroCryptoLabel")) $("macroCryptoLabel").textContent = `Crypto ${cryptoPct.toFixed(0)}%`;
    if ($("macroEquityLabel")) $("macroEquityLabel").textContent = `US Equity & AI ${equityPct.toFixed(0)}%`;
    if ($("macroCryptoFill")) $("macroCryptoFill").style.width = `${cryptoPct}%`;
    if ($("macroEquityFill")) $("macroEquityFill").style.width = `${equityPct}%`;

    plan.allocations.forEach((a) => {
      const card = document.querySelector(`#allocCardsList .alloc-card[data-sym="${a.symbol}"]`);
      if (!card) return;
      const pctEl = card.querySelector(".alloc-pct");
      if (pctEl) pctEl.textContent = `${a.weightPct.toFixed(0)}%`;
      const metricsEl = card.querySelector(".alloc-metrics-row");
      if (metricsEl) {
        metricsEl.innerHTML = `<span><strong>${fmtHype(a.allocationHype, 3)} HYPE</strong> · ${fmtUsd(a.allocationUsd)}</span><span>${a.allocationHype <= 0 ? "—" : `≈ ${fmtUnits(a.estimatedShares)} sh`}</span>`;
      }
      const btn = card.querySelector(".zap-in-trigger");
      if (btn) {
        btn.dataset.hype = String(a.allocationHype);
        btn.disabled = !state.budgetValid || Number(a.allocationHype || 0) < 0.001;
      }
    });

    const zapEligibleCount = plan.allocations.filter((a) => Number(a.allocationHype || 0) >= 0.001).length;
    if ($("zapAllBtn")) $("zapAllBtn").disabled = !state.budgetValid || zapEligibleCount === 0;
    if ($("zapAllBtnLabel")) $("zapAllBtnLabel").textContent = zapEligibleCount > 1 ? `Zap full split (${state.batchExecMode === "sequential" ? zapEligibleCount : 1} tx)` : "Zap basket";

    renderMixLoomDiagram(plan);
    renderBeforeAfterCard(plan);
  }

  // =========================================================================
  // WALLET X-RAY (Strict Separation Between Connected Wallet & Read-Only Inspect)
  // =========================================================================
  async function inspectWalletAddress(address, isConnectedOwnWallet) {
    const clean = (address || "").trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(clean)) {
      toast("Enter a valid 42-character Elysium 0x address.", "err");
      return;
    }

    const trulyOwn = Boolean(
      isConnectedOwnWallet && state.connectedWallet && state.connectedWallet.toLowerCase() === clean.toLowerCase()
    );
    state.inspectedAddress = clean;
    $("xrayIdleState").classList.add("is-hidden");
    $("xrayResults").classList.remove("is-hidden");
    $("xrayLoomStage").innerHTML = `<div class="loading-skeleton">Scanning all Montra Composites via Multicall3 + previewRedeem…</div>`;
    $("xrayPositionsCards").innerHTML = `<div class="loading-skeleton">Reading live balances…</div>`;

    try {
      const data = await apiGet(`/api/wallet/${clean}`);
      state.inspectedWalletData = data;
      if (trulyOwn) {
        state.ownWalletData = data;
        if (data.positionCount > 0 && state.rebalanceSource !== "inspected") {
          state.rebalanceSource = "own";
        }
      }
      renderWalletXray(data, trulyOwn);
      updateWalletRebalanceRibbon();
      // NEVER let a read-only inspection silently overwrite Mix Planner!
      // Only refresh Mix Planner automatically if scanning the user's OWN connected wallet.
      if (trulyOwn && state.includeExistingInPlan && state.rebalanceSource === "own" && data.positionCount > 0) {
        loadMixPlan();
      }
    } catch (err) {
      toast(`Wallet scan failed: ${err.message}`, "err");
      $("xrayLoomStage").innerHTML = `<div class="loading-skeleton">${escHtml(err.message)}</div>`;
    }
  }

  function renderWalletXray(data, isOwn) {
    const banner = $("walletIdentityBanner");
    banner.classList.remove("is-hidden");
    banner.classList.toggle("is-connected-banner", Boolean(isOwn));
    $("walletBannerTag").textContent = isOwn ? "YOUR WALLET · CONNECTED" : "READ-ONLY · PUBLIC ADDRESS";
    $("walletBannerText").textContent = isOwn
      ? `Connected as ${data.wallet} on Elysium Mainnet (#${Number(data.blockNumber).toLocaleString("en-US")}). Official Sell to HYPE, Redeem & Harvest actions are live.`
      : `Viewing public address ${data.wallet} (read-only — does not modify your connected wallet or Mix Planner unless you click Balance in Mix & Zap).`;

    $("xrayTotalUsd").textContent = fmtUsd(data.totalPortfolioUsd);
    $("xrayTotalHype").textContent = `${fmtNum(data.totalPortfolioHype, 4)} HYPE · ${data.positionCount} composite${data.positionCount === 1 ? "" : "s"}`;
    $("xrayOverlapPct").textContent = `${data.overlapSharePct.toFixed(1)}%`;
    $("xrayOverlapSub").textContent = data.overlapCount > 0 ? `${data.overlapCount} repeated token${data.overlapCount === 1 ? "" : "s"} across baskets` : "No multi-basket overlap";
    $("xrayRewardsUsd").textContent = fmtUsd(data.totalRewardsUsd);
    $("xrayNativeHype").textContent = `Included in NAV · Gas: ${fmtNum(data.nativeHype, 4)} HYPE`;
    $("xrayEffective").textContent = data.uniqueUnderlying > 0 ? `${data.effectiveAssets.toFixed(1)} / ${data.uniqueUnderlying}` : "0";
    const clsText = Object.entries(data.classBreakdown || {}).map(([k, v]) => `${k.split(" ")[0]} ${v.toFixed(0)}%`).join(" · ");
    $("xrayClassSplit").textContent = clsText || `Scanned ${data.scannedComposites} composites`;

    $("xrayWarnings").innerHTML = (data.warnings || [])
      .map((w) => `<div class="notice-card sev-${escHtml(w.severity)}"><div class="notice-title">${escHtml(w.title)}</div><div class="notice-detail">${escHtml(w.detail)}</div></div>`)
      .join("");

    if (data.positionCount === 0) {
      $("xrayZeroHoldings").classList.remove("is-hidden");
      $("xrayPopulatedContent").classList.add("is-hidden");
      $("xrayZeroCopy").textContent = `${shortAddr(data.wallet)} holds 0 shares across all ${data.scannedComposites} Montra Composites (wallet balance: ${fmtNum(data.nativeHype, 4)} HYPE). Plan your first anti-overlap split in Mix & Zap.`;
      return;
    }

    $("xrayZeroHoldings").classList.add("is-hidden");
    $("xrayPopulatedContent").classList.remove("is-hidden");

    if ($("xrayPositionsTitle")) {
      $("xrayPositionsTitle").textContent = isOwn ? "Held Composites & Actions" : "Held Composites";
    }
    if ($("xrayPositionsSub")) {
      $("xrayPositionsSub").textContent = isOwn
        ? "Exit directly to native HYPE via CompositeZapV3, Redeem in-kind, or Harvest rewards."
        : "Read-only on-chain snapshot · Connect your own wallet to Sell to HYPE, Redeem, or Harvest.";
    }

    const posCards = $("xrayPositionsCards");
    posCards.innerHTML = data.positions
      .map((p) => {
        let actionsHtml = "";
        if (isOwn) {
          const isInKindOnly = (p.flags || []).includes("in_kind_only");
          const harvestBtn = p.canHarvest
            ? `<button type="button" class="btn-ghost-sm harvest-trigger" data-addr="${escHtml(p.address)}" data-sym="${escHtml(p.symbol)}">Harvest</button>`
            : "";
          const sellHypeBtn = isInKindOnly
            ? ""
            : `<button type="button" class="btn-zap-pill sell-hype-trigger" data-addr="${escHtml(p.address)}" data-sym="${escHtml(p.symbol)}" data-wallet="${escHtml(data.wallet)}" title="Sell directly to native HYPE via official CompositeZapV3.zapOut">Sell to HYPE</button>`;
          const redeemBtn = `<button type="button" class="${isInKindOnly ? "btn-zap-pill" : "btn-ghost-sm"} redeem-trigger" data-addr="${escHtml(p.address)}" data-sym="${escHtml(p.symbol)}" data-wallet="${escHtml(data.wallet)}" title="Redeem in-kind into underlying ERC-20 tokens">Redeem</button>`;
          actionsHtml = `${harvestBtn}${sellHypeBtn}${redeemBtn}`;
        } else {
          const mUrl = p.montraUrl || `https://composites.montramarkets.xyz/c/${String(p.address || "").toLowerCase()}`;
          actionsHtml = `<span class="tag">Read-only</span><a href="${escHtml(mUrl)}" target="_blank" rel="noopener noreferrer" class="btn-ghost-sm">Montra ↗</a>`;
        }
        const badges = [];
        if (p.isHouseLookalike || (p.flags || []).includes("house_impersonator")) {
          badges.push(`<span class="tag tag-danger" title="Montra API house flag: unofficial lookalike naming">Lookalike</span>`);
        }
        if ((p.flags || []).includes("stranded_rewards")) {
          badges.push(`<span class="tag tag-danger">Stranded</span>`);
        } else if (p.byMontra) {
          badges.push(`<span class="tag tag-safe">Flagship</span>`);
        } else {
          badges.push(`<span class="tag">Community</span>`);
        }

        return `
          <div class="alloc-card" data-sym="${escHtml(p.symbol)}">
            <div class="alloc-card-top">
              <div class="alloc-ident">
                <span class="token-dot ${dotClassFor(p.symbol)}"></span>
                <span class="alloc-sym">${escHtml(p.symbol)}</span>
                <span class="alloc-pct">${p.portfolioPct.toFixed(1)}%</span>
                ${badges.join("")}
              </div>
              <div class="alloc-actions">${actionsHtml}</div>
            </div>
            <div class="alloc-metrics-row">
              <span><strong>${fmtUsd(p.valueUsd)}</strong> · ${fmtNum(p.valueHype, 3)} HYPE</span>
              <span>${fmtNum(p.shares, 4)} sh</span>
            </div>
            <div class="alloc-route-note">
              <span>${escHtml(p.name)}</span>
              <span class="mono-sm">Rewards in NAV: ${p.rewardsUsd > 0 ? fmtUsd(p.rewardsUsd) : "—"}</span>
            </div>
            <div class="alloc-bar-track"><div class="alloc-bar-fill" style="width:${Math.min(100, p.portfolioPct)}%"></div></div>
          </div>`;
      })
      .join("");

    bindCardSpotlight(posCards);
    posCards.querySelectorAll(".alloc-card").forEach((card) => {
      card.addEventListener("mouseenter", () => highlightLoomSymbol($("xrayLoomStage"), "left", card.dataset.sym, "#xrayPositionsCards .alloc-card"));
      card.addEventListener("mouseleave", () => highlightLoomSymbol($("xrayLoomStage"), null, null, "#xrayPositionsCards .alloc-card"));
    });
    if (isOwn) {
      posCards.querySelectorAll(".harvest-trigger").forEach((btn) => btn.addEventListener("click", () => openHarvestDrawer(btn.dataset.addr, btn.dataset.sym)));
      posCards.querySelectorAll(".sell-hype-trigger").forEach((btn) => btn.addEventListener("click", () => openZapOutDrawer(btn.dataset.addr, btn.dataset.sym, btn.dataset.wallet)));
      posCards.querySelectorAll(".redeem-trigger").forEach((btn) => btn.addEventListener("click", () => openRedeemDrawer(btn.dataset.addr, btn.dataset.sym, btn.dataset.wallet)));
    }

    const leftBaskets = data.positions.map((p) => ({ symbol: p.symbol, weightPct: p.portfolioPct, subLabel: fmtUsd(p.valueUsd) }));
    renderLoomSVG($("xrayLoomStage"), leftBaskets, data.underlying, `Block #${Number(data.blockNumber).toLocaleString("en-US")}`, `HHI ${data.hhi.toFixed(0)} · ${data.overlapCount} overlapping`, "#xrayPositionsCards .alloc-card");
    renderMobileLoomList($("xrayLoomMobileList"), data.underlying);

    $("xrayUnderlyingBody").innerHTML = data.underlying
      .map((u) => {
        const originHtml = u.sources.map((s) => `<span class="tag ${u.isOverlap ? "tag-overlap" : ""}">${escHtml(s.composite)} ${s.sharePct.toFixed(1)}%</span>`).join(" ");
        return `
          <tr>
            <td><div class="sym-main">${escHtml(u.symbol)} ${u.isOverlap ? `<span class="tag tag-overlap">Overlap ×${u.sourceCount}</span>` : ""}</div></td>
            <td><span class="sym-sub">${escHtml(u.assetClass)}</span></td>
            <td class="num">${fmtUnits(u.units)}</td>
            <td class="num">${fmtUsd(u.usd)}</td>
            <td class="num ${u.isOverlap ? "overlap-text" : ""}">${u.sharePct.toFixed(1)}%</td>
            <td><div style="display:flex;flex-wrap:wrap;gap:5px;">${originHtml}</div></td>
          </tr>`;
      })
      .join("");
  }

  function clearWalletView() {
    state.inspectedAddress = null;
    state.inspectedWalletData = null;
    if (state.rebalanceSource === "inspected") {
      state.rebalanceSource = state.connectedWallet && state.ownWalletData && state.ownWalletData.positionCount > 0 ? "own" : null;
    }
    if ($("walletAddressInput")) $("walletAddressInput").value = "";
    $("walletIdentityBanner").classList.add("is-hidden");
    $("xrayResults").classList.add("is-hidden");
    $("xrayIdleState").classList.remove("is-hidden");
    updateWalletRebalanceRibbon();
    loadMixPlan();
  }

  // =========================================================================
  // MARKET FLOW (With Pagination)
  // =========================================================================
  const FLOW_PAGE_SIZE = 10;

  async function loadFlowFeed({ background = false } = {}) {
    try {
      const data = await apiGet("/api/flow?limit=60");
      state.flow = data;
      if (!background) state.flowPage = 1;
      const badge = $("flowNoticeCount");
      if (badge) {
        const evCount = (data.counts && data.counts.total) || (data.events || []).length;
        badge.textContent = String(evCount);
        badge.classList.toggle("has-val", evCount > 0);
      }
      renderFlowView(data);
      requestAnimationFrame(syncAllThumbs);
    } catch (err) {
      if (!background) toast(`Market flow error: ${err.message}`, "err");
    }
  }

  function renderFlowView(data) {
    if ($("flowSyncMeta")) {
      $("flowSyncMeta").textContent = `${data.counts.lp} LP moves · ${data.counts.arb} atomic arbs · Block #${Number(data.registry.blockNumber).toLocaleString("en-US")}`;
    }
    if ($("flowNoticesGrid")) {
      $("flowNoticesGrid").innerHTML = (data.notices || [])
        .map((n) => `<div class="notice-card sev-${escHtml(n.severity)}"><div class="notice-title">${escHtml(n.title)}</div><div class="notice-detail">${escHtml(n.detail)}</div></div>`)
        .join("");
    }
    renderFlowTable();
  }

  function renderFlowTable() {
    if (!state.flow) return;
    const f = state.flowFilter;
    const rows = (state.flow.events || []).filter((e) => {
      if (f === "all") return true;
      if (f === "swap") return e.category === "swap" || e.category === "mint" || e.category === "redeem";
      return e.category === f;
    });

    const tbody = $("flowTapeBody");
    const pagEl = $("flowPagination");
    if (!tbody) return;
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-row">No matching events in the latest window.</td></tr>`;
      if (pagEl) pagEl.innerHTML = "";
      return;
    }

    const total = rows.length;
    const totalPages = Math.max(1, Math.ceil(total / FLOW_PAGE_SIZE));
    const page = Math.min(totalPages, Math.max(1, Number(state.flowPage || 1)));
    state.flowPage = page;
    const startIdx = (page - 1) * FLOW_PAGE_SIZE;
    const pageRows = rows.slice(startIdx, startIdx + FLOW_PAGE_SIZE);

    tbody.innerHTML = pageRows
      .map((e) => {
        const tagClass = e.isAtomicArb ? "tag-cobalt" : e.kind === "remove" ? "tag-overlap" : e.kind === "add" ? "tag-safe" : "";
        const lookalikeBadge = e.isHouseLookalike
          ? ` <span class="tag tag-danger" title="Montra API house flag: unofficial lookalike naming">Lookalike</span>`
          : "";
        const acctBtn =
          e.accountFull && e.accountFull.startsWith("0x")
            ? `<button type="button" class="account-btn inspect-from-tape" data-addr="${escHtml(e.accountFull)}">${escHtml(e.account)}</button>`
            : `<span class="mono-sm muted">${escHtml(e.account || "—")}</span>`;
        const txLink = e.explorerTxUrl ? `<a href="${escHtml(e.explorerTxUrl)}" target="_blank" rel="noopener noreferrer" class="btn-ghost-sm">Tx ↗</a>` : "—";

        return `
          <tr>
            <td><span class="tag ${tagClass}">${escHtml(e.label)}</span></td>
            <td><strong>${escHtml(e.symbol)}</strong>${lookalikeBadge}</td>
            <td class="num">${fmtNum(e.hype, 3)} HYPE</td>
            <td class="num">${fmtUsd(e.usd)}</td>
            <td>${acctBtn}</td>
            <td class="num">${txLink}</td>
          </tr>`;
      })
      .join("");

    tbody.querySelectorAll(".inspect-from-tape").forEach((btn) => {
      btn.addEventListener("click", () => {
        const addr = btn.dataset.addr;
        switchTab("xray");
        if ($("walletAddressInput")) $("walletAddressInput").value = addr;
        inspectWalletAddress(addr, Boolean(state.connectedWallet && state.connectedWallet.toLowerCase() === addr.toLowerCase()));
      });
    });

    if (pagEl) {
      const fromN = startIdx + 1;
      const toN = Math.min(total, startIdx + pageRows.length);
      const pageButtons = Array.from({ length: totalPages }, (_, i) => i + 1)
        .map((n) => `<button type="button" class="page-btn ${n === page ? "is-active" : ""}" data-page="${n}">${n}</button>`)
        .join("");

      pagEl.innerHTML = `
        <span class="page-info">Showing ${fromN}–${toN} of ${total} events</span>
        <div class="page-controls">
          <button type="button" class="page-btn" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>← Prev</button>
          ${pageButtons}
          <button type="button" class="page-btn" data-page="${page + 1}" ${page >= totalPages ? "disabled" : ""}>Next →</button>
        </div>
      `;

      pagEl.querySelectorAll(".page-btn[data-page]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const target = Number(btn.dataset.page);
          if (!Number.isFinite(target) || target < 1 || target > totalPages || target === state.flowPage) return;
          state.flowPage = target;
          renderFlowTable();
        });
      });
    }
  }

  // =========================================================================
  // REAL EIP-1193 WALLET CONNECTION (ELYSIUM 99901)
  // =========================================================================
  async function syncConnectedWalletData(addr, updateXrayView = false) {
    if (!addr) return null;
    try {
      const data = await apiGet(`/api/wallet/${addr}`);
      if (!state.connectedWallet || state.connectedWallet.toLowerCase() !== addr.toLowerCase()) return null;
      state.ownWalletData = data;
      if (data.positionCount > 0 && state.rebalanceSource !== "inspected") {
        state.rebalanceSource = "own";
      }
      if (
        updateXrayView ||
        (state.inspectedAddress && state.inspectedAddress.toLowerCase() === addr.toLowerCase())
      ) {
        state.inspectedAddress = addr;
        state.inspectedWalletData = data;
        if ($("walletAddressInput")) $("walletAddressInput").value = addr;
        $("xrayIdleState").classList.add("is-hidden");
        $("xrayResults").classList.remove("is-hidden");
        renderWalletXray(data, true);
      }
      updateWalletRebalanceRibbon();
      if (state.includeExistingInPlan && state.rebalanceSource === "own" && data.positionCount > 0) {
        await loadMixPlan();
      }
      return data;
    } catch {
      return null;
    }
  }

  async function connectWallet(options = {}) {
    const { skipAutoRebuild = false } = options;
    if (state.connectedWallet) {
      state.connectedWallet = null;
      state.connectedChainId = null;
      state.ownWalletData = null;
      if (state.rebalanceSource === "own") state.rebalanceSource = null;
      updateConnectButtons();
      toast("Wallet disconnected from Montra Loom.");
      if (state.inspectedAddress && state.inspectedWalletData) {
        renderWalletXray(state.inspectedWalletData, false);
      }
      updateWalletRebalanceRibbon();
      await loadMixPlan();
      if (!skipAutoRebuild && isDrawerOpen()) await rebuildOpenDrawerForActiveAccount({ syncFromPlan: true });
      return;
    }

    const eth = window.ethereum;
    if (!eth) {
      toast("No EVM wallet extension detected. Install MetaMask or Rabby, or inspect any 0x address read-only in Wallet X-Ray.", "err");
      return;
    }

    try {
      const accounts = await eth.request({ method: "eth_requestAccounts" });
      if (!accounts || !accounts.length) return;
      state.connectedWallet = accounts[0];
      const chainHex = await eth.request({ method: "eth_chainId" });
      state.connectedChainId = parseInt(chainHex, 16);
      if (state.connectedChainId !== ELYSIUM_CHAIN_ID_DEC) await ensureElysiumNetwork(eth);
      updateConnectButtons();
      toast(`Connected ${shortAddr(state.connectedWallet)} on Elysium.`, "ok");

      // Scan connected wallet & await updated wallet-aware Mix Plan FIRST so open modals/queues use the NEW rebalanced split!
      const shouldShowInXray = state.activeTab === "xray" || !state.inspectedAddress;
      await syncConnectedWalletData(state.connectedWallet, shouldShowInXray);

      if (!skipAutoRebuild && isDrawerOpen()) {
        await rebuildOpenDrawerForActiveAccount({ syncFromPlan: true });
      }
    } catch (err) {
      toast(err.message || "Wallet connection canceled.", "err");
    }
  }

  async function ensureElysiumNetwork(eth) {
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: ELYSIUM_CHAIN_ID_HEX }] });
      state.connectedChainId = ELYSIUM_CHAIN_ID_DEC;
    } catch (switchErr) {
      if (switchErr && switchErr.code === 4902) {
        await eth.request({ method: "wallet_addEthereumChain", params: [ELYSIUM_CHAIN_PARAMS] });
        state.connectedChainId = ELYSIUM_CHAIN_ID_DEC;
      } else {
        throw new Error("Please switch your wallet network to Elysium Mainnet (Chain ID 99901).");
      }
    }
  }

  function updateConnectButtons() {
    const mainBtn = $("connectWalletBtn");
    const xrayBtn = $("xrayConnectBtn");
    if (state.connectedWallet) {
      mainBtn.textContent = `${shortAddr(state.connectedWallet)} · Disconnect`;
      mainBtn.classList.add("is-connected");
      if (xrayBtn) xrayBtn.textContent = `Scan my wallet (${shortAddr(state.connectedWallet)})`;
    } else {
      mainBtn.textContent = "Connect wallet";
      mainBtn.classList.remove("is-connected");
      if (xrayBtn) xrayBtn.textContent = "Connect my wallet";
    }
  }

  // =========================================================================
  // CENTERED DEFI CHECKOUT MODAL (Live-Simulated, Recipient-Bound, Race-Safe)
  // =========================================================================
  function isDrawerOpen() {
    return Boolean($("txDrawerBackdrop") && !$("txDrawerBackdrop").classList.contains("is-hidden"));
  }

  function openDrawerShell(kicker, title, showQueue = false) {
    state.pendingTx = null;
    state.txSubmitting = false;
    $("txDrawerKicker").textContent = kicker;
    $("txDrawerTitle").textContent = title;
    $("txDrawerStatus").textContent = "";
    $("txDrawerBody").innerHTML = `<div class="loading-skeleton">Verifying Montra Registry &amp; running live Elysium simulation…</div>`;
    $("confirmTxBtn").disabled = true;
    $("confirmTxBtn").textContent = "Simulating…";
    if ($("txQueueWrap")) $("txQueueWrap").classList.toggle("is-hidden", !showQueue);
    if ($("nextQueueBtn")) $("nextQueueBtn").classList.toggle("is-hidden", !showQueue);
    $("txDrawerBackdrop").classList.remove("is-hidden");
  }

  function closeTxDrawer() {
    state.drawerRequestId += 1;
    $("txDrawerBackdrop").classList.add("is-hidden");
    state.pendingTx = null;
    state.drawerContext = null;
    state.txSubmitting = false;
    state.txQueue = [];
    state.txQueueIdx = 0;
    state.txQueueDone = new Set();
    state.txQueueAccount = null;
  }

  function txLocked() {
    return state.txSubmitting || Boolean(state.drawerContext && state.drawerContext.sent);
  }

  async function rebuildOpenDrawerForActiveAccount(options = {}) {
    const { syncFromPlan = false } = options;
    if (!isDrawerOpen() || !state.drawerContext) return false;
    const ctx = state.drawerContext;
    // Already handed to the wallet / broadcast: never re-arm the same purchase after a lock, unlock or account event.
    if (ctx.sent) return false;
    if (ctx.action === "zapBatch") {
      let nextSteps = ctx.steps || [];
      if (syncFromPlan && state.plan && Array.isArray(state.plan.allocations)) {
        const updatedSteps = state.plan.allocations.filter((a) => Number(a.allocationHype || 0) >= 0.001);
        if (updatedSteps.length) nextSteps = updatedSteps;
      }
      if (nextSteps.length === 1) {
        await openSingleZapInDrawer(nextSteps[0].address, nextSteps[0].symbol, nextSteps[0].allocationHype, ctx.slippageBps, true, null);
      } else if (nextSteps.length > 1) {
        await openAtomicZapBatchDrawer(nextSteps, ctx.slippageBps);
      }
      return;
    }
    if (ctx.action === "zapIn") {
      if (state.txQueue.length > 0) {
        const activeAccLower = state.connectedWallet ? state.connectedWallet.toLowerCase() : null;
        const sameQueueAccount = Boolean(
          activeAccLower && state.txQueueAccount && activeAccLower === state.txQueueAccount
        );
        // Preserve already-completed ✓ steps if the wallet was locked/reconnected for the SAME account!
        const preserveProgress = state.txQueueDone.size > 0 && (!activeAccLower || sameQueueAccount);
        if (syncFromPlan && !preserveProgress && state.plan && Array.isArray(state.plan.allocations)) {
          const updatedSteps = state.plan.allocations.filter((a) => Number(a.allocationHype || 0) >= 0.001);
          if (updatedSteps.length) {
            state.txQueue = updatedSteps;
            state.txQueueIdx = 0;
            state.txQueueDone = new Set();
          }
          state.txQueueAccount = activeAccLower;
        } else if (activeAccLower && !state.txQueueAccount) {
          state.txQueueAccount = activeAccLower;
        }
        await loadCurrentQueueStep(ctx.slippageBps);
      } else {
        let nextHype = ctx.hypeAmount;
        let rebalanceNote = null;
        if (syncFromPlan && ctx.fromPlan && state.plan && Array.isArray(state.plan.allocations)) {
          const match = state.plan.allocations.find((a) => a.symbol === ctx.symbol);
          if (match && Number(match.allocationHype || 0) >= 0.001) {
            nextHype = Number(match.allocationHype);
          } else if (match && Number(match.allocationHype || 0) <= 0) {
            // Stay on the composite the user explicitly clicked — NEVER jump to another composite silently!
            rebalanceNote = `Note: your connected wallet already holds ${ctx.symbol} (the rebalanced plan recommends 0% additional ${ctx.symbol}). You can still Zap ${ctx.symbol} below, or close and use Zap full split.`;
          }
        }
        await openSingleZapInDrawer(ctx.compositeAddr, ctx.symbol, nextHype, ctx.slippageBps, Boolean(ctx.fromPlan), rebalanceNote);
      }
    } else if (ctx.action === "harvest") {
      await openHarvestDrawer(ctx.compositeAddr, ctx.symbol);
    } else if (ctx.action === "zapOut") {
      if (!state.connectedWallet) {
        closeTxDrawer();
        toast("Wallet disconnected — closed Sell to HYPE modal.", "info");
        return;
      }
      await openZapOutDrawer(ctx.compositeAddr, ctx.symbol, state.connectedWallet, ctx.sharesPct || 100, ctx.slippageBps);
    } else if (ctx.action === "redeem") {
      if (!state.connectedWallet) {
        closeTxDrawer();
        toast("Wallet disconnected — closed Redeem modal.", "info");
        return;
      }
      await openRedeemDrawer(ctx.compositeAddr, ctx.symbol, state.connectedWallet, ctx.sharesPct || 100);
    }
  }

  function buildBatchModeToggleHtml(count, activeMode) {
    return `
      <div class="recessed-tray batch-mode-tray" id="batchModeTray" role="tablist" aria-label="Execution mode">
        <button type="button" class="tray-btn ${activeMode === "atomic" ? "is-active" : ""}" data-bmode="atomic">1-Tx Atomic (Multicall3)</button>
        <button type="button" class="tray-btn ${activeMode === "sequential" ? "is-active" : ""}" data-bmode="sequential">Step-by-Step (${count} tx)</button>
      </div>`;
  }

  function bindBatchModeToggle(steps, usedSlippage) {
    const tray = $("batchModeTray");
    if (!tray) return;
    tray.querySelectorAll("[data-bmode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (txLocked()) return;
        const nextMode = btn.dataset.bmode;
        if (nextMode === state.batchExecMode) return;
        state.batchExecMode = nextMode;
        if ($("zapAllBtnLabel") && steps.length > 1) {
          $("zapAllBtnLabel").textContent =
            nextMode === "atomic" ? "Zap full split (1 tx)" : `Zap full split (${steps.length} tx)`;
        }
        if (nextMode === "atomic") {
          openAtomicZapBatchDrawer(steps, usedSlippage);
        } else {
          state.txQueue = steps;
          state.txQueueIdx = 0;
          state.txQueueDone = new Set();
          state.txQueueAccount = state.connectedWallet ? state.connectedWallet.toLowerCase() : null;
          loadCurrentQueueStep(usedSlippage);
        }
      });
    });
  }

  function renderQueueStepper() {
    const wrap = $("txQueueWrap");
    const stepper = $("txQueueStepper");
    const prog = $("txQueueProgressFill");
    const nextBtn = $("nextQueueBtn");
    if (!state.txQueue.length || !stepper) {
      if (wrap) wrap.classList.add("is-hidden");
      if (nextBtn) nextBtn.classList.add("is-hidden");
      return;
    }
    if (wrap) wrap.classList.remove("is-hidden");
    stepper.style.setProperty("--step-cols", String(Math.min(4, state.txQueue.length)));
    stepper.innerHTML = state.txQueue
      .map((item, idx) => {
        const isDone = state.txQueueDone.has(idx);
        const isCur = idx === state.txQueueIdx;
        const badge = isDone ? "✓" : String(idx + 1);
        return `
          <button type="button" class="queue-step-pill ${isCur ? "is-current" : ""} ${isDone ? "is-done" : ""}" data-qidx="${idx}">
            <span class="qstep-top"><span class="qstep-num">${badge}</span><span class="qstep-sym">${escHtml(item.symbol)}</span></span>
            <span class="qstep-amt">${fmtHype(item.allocationHype, 2)} HYPE</span>
          </button>`;
      })
      .join("");

    if (prog) {
      const pct = ((state.txQueueIdx + 1) / state.txQueue.length) * 100;
      prog.style.width = `${pct.toFixed(1)}%`;
    }
    if (nextBtn) {
      const hasMore = state.txQueue.length > 1;
      nextBtn.classList.toggle("is-hidden", !hasMore);
      const isLast = state.txQueueIdx >= state.txQueue.length - 1;
      nextBtn.textContent = isLast ? "← Step 1" : `Next (${state.txQueueIdx + 2}/${state.txQueue.length}) →`;
    }

    stepper.querySelectorAll(".queue-step-pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.txSubmitting) return;
        state.txQueueIdx = Number(btn.dataset.qidx);
        loadCurrentQueueStep();
      });
    });
  }

  async function openBatchZapQueue() {
    if (!state.budgetValid || !state.plan || !state.plan.allocations) return;
    const steps = state.plan.allocations.filter((a) => Number(a.allocationHype || 0) >= 0.001);
    if (!steps.length) return;
    if (steps.length === 1) {
      await openSingleZapInDrawer(steps[0].address, steps[0].symbol, steps[0].allocationHype, null, true, null);
      return;
    }
    if (state.batchExecMode === "atomic") {
      await openAtomicZapBatchDrawer(steps);
      return;
    }
    state.txQueue = steps;
    state.txQueueIdx = 0;
    state.txQueueDone = new Set();
    state.txQueueAccount = state.connectedWallet ? state.connectedWallet.toLowerCase() : null;
    await loadCurrentQueueStep();
  }

  async function openAtomicZapBatchDrawer(steps, overrideSlippageBps = null) {
    if (!steps || !steps.length) return;
    if (steps.length === 1) {
      await openSingleZapInDrawer(steps[0].address, steps[0].symbol, steps[0].allocationHype, overrideSlippageBps, true, null);
      return;
    }
    const usedSlippage = overrideSlippageBps !== null ? Number(overrideSlippageBps) : Number(state.slippageBps);
    state.txQueue = [];
    state.txQueueIdx = 0;
    state.txQueueDone = new Set();
    state.txQueueAccount = null;
    state.drawerContext = {
      action: "zapBatch",
      steps,
      slippageBps: usedSlippage,
      fromPlan: true,
    };

    const titleSyms = steps.map((s) => s.symbol).join(" + ");
    openDrawerShell("1-TX ATOMIC · MULTICALL3 → COMPOSITEZAPV3", `Atomic Zap · ${titleSyms}`, false);
    const reqId = ++state.drawerRequestId;

    try {
      const tx = await apiPost("/api/tx/zap-batch", {
        items: steps.map((s) => ({
          compositeAddress: s.address,
          hypeAmount: Number(s.allocationHype),
        })),
        recipientAddress: state.connectedWallet || null,
        senderAddress: state.connectedWallet || null,
        slippageBps: usedSlippage,
      });
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      renderDrawerPayload(tx, buildBatchModeToggleHtml(steps.length, "atomic"));
      bindBatchModeToggle(steps, usedSlippage);
      if (!state.connectedWallet) {
        $("txDrawerStatus").textContent = "Preview mode · atomic calldata is withheld until you connect your Elysium wallet.";
      }
    } catch (err) {
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      $("txDrawerBody").innerHTML = `${buildBatchModeToggleHtml(steps.length, "atomic")}<div class="notice-card sev-high"><div class="notice-title">Could not build Atomic Batch Zap</div><div class="notice-detail">${escHtml(err.message)}</div></div>`;
      bindBatchModeToggle(steps, usedSlippage);
      $("confirmTxBtn").disabled = true;
      $("confirmTxBtn").textContent = "Unavailable";
    }
  }

  async function loadCurrentQueueStep(overrideSlippageBps = null) {
    const step = state.txQueue[state.txQueueIdx];
    if (!step) return;
    openDrawerShell(`GUIDED ZAP · STEP ${state.txQueueIdx + 1} OF ${state.txQueue.length}`, `Zap into ${step.symbol}`, true);
    renderQueueStepper();
    const usedSlippage = overrideSlippageBps !== null ? Number(overrideSlippageBps) : Number(state.slippageBps);
    const toggleHtml =
      state.txQueue.length > 1 && state.txQueueDone.size === 0
        ? buildBatchModeToggleHtml(state.txQueue.length, "sequential")
        : "";
    await fetchAndRenderZapIn(step.address, step.symbol, step.allocationHype, overrideSlippageBps, true, null, toggleHtml);
    if (toggleHtml) bindBatchModeToggle(state.txQueue, usedSlippage);
  }

  async function openSingleZapInDrawer(compositeAddr, symbol, hypeAmount, overrideSlippageBps = null, fromPlan = false, extraNote = null) {
    if (fromPlan && !state.budgetValid) return;
    state.txQueue = [];
    state.txQueueIdx = 0;
    state.txQueueDone = new Set();
    state.txQueueAccount = null;
    openDrawerShell("OFFICIAL MONTRA COMPOSITEZAPV3", `Zap into ${symbol}`, false);
    await fetchAndRenderZapIn(compositeAddr, symbol, hypeAmount, overrideSlippageBps, fromPlan, extraNote, "");
  }

  async function fetchAndRenderZapIn(compositeAddr, symbol, hypeAmount, overrideSlippageBps = null, fromPlan = false, extraNote = null, topControlsHtml = "") {
    const usedSlippage = overrideSlippageBps !== null ? Number(overrideSlippageBps) : Number(state.slippageBps);
    state.drawerContext = {
      action: "zapIn",
      compositeAddr,
      symbol,
      hypeAmount: Number(hypeAmount),
      slippageBps: usedSlippage,
      fromPlan: Boolean(fromPlan),
      extraNote: extraNote || null,
    };

    const reqId = ++state.drawerRequestId;
    if (!Number.isFinite(Number(hypeAmount)) || Number(hypeAmount) < 0.001) {
      $("txDrawerBody").innerHTML = `${topControlsHtml}<div class="notice-card sev-high"><div class="notice-title">Amount below minimum</div><div class="notice-detail">Minimum Zap In amount per composite is 0.001 HYPE (Elysium network gas is ~0.0004–0.0011 HYPE per zap). Raise your budget or allocate more weight to ${escHtml(symbol)}.</div></div>`;
      $("confirmTxBtn").disabled = true;
      $("confirmTxBtn").textContent = "Minimum 0.001 HYPE";
      return;
    }

    try {
      // NEVER pass 0x000…0001! Preview mode sends null so backend never generates signable calldata.
      const tx = await apiPost("/api/tx/zap-in", {
        compositeAddress: compositeAddr,
        recipientAddress: state.connectedWallet || null,
        senderAddress: state.connectedWallet || null,
        hypeAmount: Number(hypeAmount),
        slippageBps: usedSlippage,
      });
      // Race-condition guard: discard stale responses if user clicked Next or closed modal
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      const noteHtml = extraNote
        ? `<div class="tx-inline-note is-warn"><span class="tx-note-dot"></span><span>${escHtml(extraNote)}</span></div>`
        : "";
      renderDrawerPayload(tx, `${topControlsHtml}${noteHtml}`);
      if (!state.connectedWallet) {
        $("txDrawerStatus").textContent = "Preview mode · calldata is withheld until you connect your Elysium wallet.";
      }
    } catch (err) {
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      $("txDrawerBody").innerHTML = `${topControlsHtml}<div class="notice-card sev-high"><div class="notice-title">Could not build Zap transaction</div><div class="notice-detail">${escHtml(err.message)}</div></div>`;
      $("confirmTxBtn").disabled = true;
      $("confirmTxBtn").textContent = "Unavailable";
    }
  }

  function compactRouteLabel(routeStr) {
    const s = String(routeStr || "");
    if (/unwrap/i.test(s)) return "Direct unwrap";
    if (/wrap/i.test(s)) return "Direct wrap";
    if (/in-kind/i.test(s)) return "In-kind";
    const m = s.match(/(\d+)-hop/i);
    if (m) return `${m[1]}-hop v4`;
    return s;
  }

  function getTxActionVerb(tx) {
    if (!tx) return "Submit";
    if (tx.action === "zapBatch") {
      const n = Number(tx.basketCount || (tx.baskets || []).length || 2);
      return `Atomic Zap (${n} baskets)`;
    }
    if (tx.action === "zapIn") return `Zap ${tx.symbol || ""}`.trim();
    if (tx.action === "zapOut") {
      return tx.step === "approve"
        ? `Approve ${tx.symbol || ""} (1/2)`
        : `Sell ${tx.symbol || ""} → HYPE`;
    }
    if (tx.action === "redeem") return "Redeem";
    return "Harvest";
  }

  function renderDrawerPayload(tx, extraControlsHtml = "") {
    // Record local browser receipt time so PC clock skew never triggers false quote expiry!
    tx._receivedAt ??= Date.now();
    state.pendingTx = tx;
    const isConnected = Boolean(state.connectedWallet);
    const hypeUsd = (state.overview && state.overview.hypeUsd) || (state.plan && state.plan.hypeUsd) || 0;
    const sim = tx.simulation || {};
    const decErr = sim.decodedError || {};
    const isLiquidityCap = Boolean(decErr.insufficientLiquidity || decErr.code === "PartialFill");
    const isExtremeImpact = decErr.code === "ExtremeImpact";
    const calldataBytes = Number(tx.calldataBytes || (tx.data ? Math.max(0, (String(tx.data).length - 2) / 2) : 0));
    const estGasTxt = tx.estimatedGas ? Number(tx.estimatedGas).toLocaleString("en-US") : "—";
    const limitGasTxt = tx.gasLimitDec ? Number(tx.gasLimitDec).toLocaleString("en-US") : "—";

    // 0. Live Elysium Pre-Sign Simulation Banner
    let simBannerHtml = "";
    if (sim.routeOk === false) {
      const curSlip = Number(tx.slippageBps || state.slippageBps || 150);
      // Do NOT offer slippage retries on PartialFill or ExtremeImpact
      const canRetrySlip =
        (tx.action === "zapIn" || tx.action === "zapBatch" || tx.action === "zapOut") &&
        !isLiquidityCap &&
        !isExtremeImpact;
      const retryOpts = canRetrySlip ? [250, 500].filter((b) => b > curSlip) : [];
      const retryBtns = retryOpts
        .map((bps) => `<button type="button" class="tx-mini-btn retry-slip-btn" data-bps="${bps}">Retry at ${(bps / 100).toFixed(1)}%</button>`)
        .join("");
      const extremeRedeemBtn =
        isExtremeImpact && tx.action === "zapOut"
          ? `<button type="button" class="tx-mini-btn switch-redeem-btn">Switch to Redeem in-kind →</button>`
          : "";
      const bannerTitle = isLiquidityCap
        ? "Insufficient pool liquidity (PartialFill)"
        : isExtremeImpact
        ? "Extreme pool impact — signing blocked"
        : (sim.decodedError || {}).code === "RpcUnavailable"
        ? "Live quote unavailable"
        : "Simulation reverted on Elysium";
      simBannerHtml = `
        <div class="tx-sim-banner is-err" role="alert">
          <div class="tx-sim-head">
            <span class="tx-sim-title">✗ ${bannerTitle}</span>
            <span class="mono-sm">Signing blocked</span>
          </div>
          <div class="tx-sim-msg">${escHtml(sim.message || "On-chain eth_call reverted with current parameters.")}</div>
          ${retryBtns || extremeRedeemBtn ? `<div class="tx-sim-actions">${retryBtns}${extremeRedeemBtn}</div>` : ""}
        </div>`;
    } else if (sim.insufficientFunds) {
      simBannerHtml = `
        <div class="tx-sim-banner is-warn" role="alert">
          <div class="tx-sim-head">
            <span class="tx-sim-title">! Insufficient wallet HYPE balance</span>
            <span class="mono-sm">Gas limit ${limitGasTxt}</span>
          </div>
          <div class="tx-sim-msg">${escHtml(sim.message || "Connected wallet lacks enough native HYPE to cover max cap + gas.")}</div>
        </div>`;
    } else if (tx.previewOnly || !isConnected) {
      simBannerHtml = `
        <div class="tx-sim-banner is-ok">
          <div class="tx-sim-head">
            <span class="tx-sim-title">✓ ${tx.action === "zapBatch" ? "1-tx atomic batch simulated live on Elysium" : "Route simulated live on Elysium"}</span>
            <span class="mono-sm">Est. ${estGasTxt} · Limit ${limitGasTxt}</span>
          </div>
          <div class="tx-sim-msg">Preview only — signable calldata &amp; recipient binding activate once you connect your wallet.</div>
        </div>`;
    } else if (sim.ok) {
      const okTitle =
        tx.action === "zapBatch"
          ? `1-tx atomic batch (${tx.basketCount || (tx.baskets || []).length} baskets) simulated live`
          : tx.action === "zapOut" && tx.step === "approve"
          ? "Step 1/2 Approve & Step 2/2 zapOut verified live"
          : "Live Elysium simulation passed";
      simBannerHtml = `
        <div class="tx-sim-banner is-ok">
          <div class="tx-sim-head">
            <span class="tx-sim-title">✓ ${okTitle}</span>
            <span class="mono-sm">Est. ${estGasTxt} · Limit ${limitGasTxt}</span>
          </div>
          <div class="tx-sim-msg">Verified for ${shortAddr(tx.sender || state.connectedWallet)} · re-simulated again right before signing.</div>
        </div>`;
    }

    // 1. Visual Swap / Action Receipt Card (You Pay -> You Receive)
    const estGasHype = tx.estGasCostHype !== null && tx.estGasCostHype !== undefined ? Number(tx.estGasCostHype) : null;
    const estGasUsd =
      tx.estGasCostUsd !== null && tx.estGasCostUsd !== undefined
        ? Number(tx.estGasCostUsd)
        : estGasHype !== null && hypeUsd > 0
        ? estGasHype * hypeUsd
        : null;
    const gasPriceGwei = tx.gasPriceGwei !== null && tx.gasPriceGwei !== undefined ? Number(tx.gasPriceGwei) : null;
    const gasRatioPct = tx.gasToValuePct !== null && tx.gasToValuePct !== undefined ? Number(tx.gasToValuePct) : null;
    const isHighGas = gasRatioPct !== null && gasRatioPct >= 15;
    const gasLabel =
      tx.action === "zapOut" && tx.needsApproval
        ? "Est. total gas (approve + sell)"
        : "Est. network gas";
    const gasRatioNoun = tx.action === "zapOut" ? "of payout" : "of zap";
    const gasRowHtml =
      estGasHype !== null && Number.isFinite(estGasHype)
        ? `<div class="tx-gas-row${isHighGas ? " is-warn" : ""}">
            <span>${gasLabel}${gasPriceGwei ? ` (${gasPriceGwei.toFixed(2)} gwei)` : ""}</span>
            <span><strong>~${fmtHype(estGasHype, 5)} HYPE</strong>${estGasUsd !== null ? ` (≈ ${fmtUsd(estGasUsd)})` : ""}${isHighGas ? ` · ${gasRatioPct.toFixed(0)}% ${gasRatioNoun}` : ""}</span>
          </div>`
        : "";

    let flowCardHtml = "";
    if (tx.action === "zapBatch") {
      const simCost = Number(tx.simulatedCostHype ?? tx.estCostHype ?? 0);
      const simUsd = hypeUsd > 0 ? fmtUsd(simCost * hypeUsd) : "";
      const deltaPct = Number(tx.costDeltaPct || 0);
      const deltaStr = Math.abs(deltaPct) >= 0.05 ? ` (${deltaPct > 0 ? "+" : ""}${deltaPct.toFixed(2)}% vs NAV)` : "";
      const recLine = tx.recipient ? `All shares → ${shortAddr(tx.recipient)}` : "Connect wallet to set recipient";
      const capPctVal =
        tx.effectiveCapPct !== null && tx.effectiveCapPct !== undefined
          ? Number(tx.effectiveCapPct)
          : Number(tx.slippageBps || 150) / 100;
      const basketPillsHtml = (tx.baskets || [])
        .map(
          (b) => `
          <span class="tx-batch-pill">
            <span class="token-dot ${dotClassFor(b.symbol)}"></span>
            <strong>${escHtml(b.symbol)}</strong>
            <span>≈ ${fmtUnits(b.shares)} sh</span>
          </span>`
        )
        .join("");
      flowCardHtml = `
        <div class="tx-flow-card">
          <div class="tx-flow-slot">
            <div class="tx-slot-head">
              <span class="mini-label">${tx.quotedFromPool ? "You pay (simulated on-chain)" : "You pay (estimated)"}</span>
              <span class="mono-sm muted">${escHtml(simUsd)}${escHtml(deltaStr)}</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num">${fmtHype(simCost, 4)}</span>
              <span class="token-pill"><span class="token-dot dot-hype"></span>HYPE</span>
            </div>
            <div class="tx-slot-foot">
              <span>Max cap <strong>${fmtHype(tx.valueHype, 4)} HYPE</strong> (+${capPctVal.toFixed(1)}% slip)</span>
              <span class="loom-text">0 wei stuck · auto-refunds</span>
            </div>
          </div>

          <div class="tx-flow-bridge" aria-hidden="true">
            <span class="tx-arrow-orb">↓</span>
          </div>

          <div class="tx-flow-slot is-receive">
            <div class="tx-slot-head">
              <span class="mini-label">You receive (1 atomic tx)</span>
              <span class="mono-sm muted">${escHtml(recLine)}</span>
            </div>
            <div class="tx-batch-pills">${basketPillsHtml}</div>
          </div>
          ${gasRowHtml}
        </div>`;
    } else if (tx.action === "zapIn") {
      const simCost = Number(tx.simulatedCostHype ?? tx.estCostHype ?? 0);
      const simUsd = hypeUsd > 0 ? fmtUsd(simCost * hypeUsd) : "";
      const deltaPct = Number(tx.costDeltaPct || 0);
      const deltaStr = Math.abs(deltaPct) >= 0.05 ? ` (${deltaPct > 0 ? "+" : ""}${deltaPct.toFixed(2)}% vs NAV)` : "";
      const sym = tx.symbol || "COMPOSITE";
      const recLine = tx.recipient ? `Shares → ${shortAddr(tx.recipient)}` : "Connect wallet to set recipient";
      const capPctVal =
        tx.effectiveCapPct !== null && tx.effectiveCapPct !== undefined
          ? Number(tx.effectiveCapPct)
          : Number(tx.slippageBps || 150) / 100;
      flowCardHtml = `
        <div class="tx-flow-card">
          <div class="tx-flow-slot">
            <div class="tx-slot-head">
              <span class="mini-label">${sim.spentTotalHype ? "You pay (simulated on-chain)" : "You pay (estimated)"}</span>
              <span class="mono-sm muted">${escHtml(simUsd)}${escHtml(deltaStr)}</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num">${fmtHype(simCost, 4)}</span>
              <span class="token-pill"><span class="token-dot dot-hype"></span>HYPE</span>
            </div>
            <div class="tx-slot-foot">
              <span>Max cap <strong>${fmtHype(tx.valueHype, 4)} HYPE</strong> (+${capPctVal.toFixed(1)}% slip)</span>
              <span class="loom-text">Unspent auto-refunds</span>
            </div>
          </div>

          <div class="tx-flow-bridge" aria-hidden="true">
            <span class="tx-arrow-orb">↓</span>
          </div>

          <div class="tx-flow-slot is-receive">
            <div class="tx-slot-head">
              <span class="mini-label">You receive</span>
              <span class="mono-sm muted">${escHtml(recLine)}</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num loom-text">≈ ${fmtUnits(tx.shares)}</span>
              <span class="token-pill"><span class="token-dot ${dotClassFor(sym)}"></span>${escHtml(sym)}</span>
            </div>
          </div>
          ${gasRowHtml}
        </div>`;
    } else if (tx.action === "zapOut") {
      const sym = tx.symbol || "COMPOSITE";
      const expHype = Number(tx.expectedHypeOut || 0);
      const minHype = Number(tx.minHypeOut || 0);
      const expUsd = hypeUsd > 0 && expHype > 0 ? fmtUsd(expHype * hypeUsd) : "";
      const vsNav = Number(tx.vsNavPct || 0);
      const vsNavStr = Math.abs(vsNav) >= 0.01 ? ` (${vsNav > 0 ? "+" : ""}${vsNav.toFixed(2)}% vs NAV)` : "";
      const slipPct = (Number(tx.slippageBps || 150) / 100).toFixed(1);
      flowCardHtml = `
        <div class="tx-flow-card">
          <div class="tx-flow-slot">
            <div class="tx-slot-head">
              <span class="mini-label">You sell</span>
              <span class="mono-sm muted">${Number(tx.sharesPct || 100).toFixed(0)}% of balance · ${tx.needsApproval ? "Step 1/2 Approve" : "Step 2/2 Sell"}</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num">${fmtUnits(tx.shares)}</span>
              <span class="token-pill"><span class="token-dot ${dotClassFor(sym)}"></span>${escHtml(sym)}</span>
            </div>
          </div>

          <div class="tx-flow-bridge" aria-hidden="true">
            <span class="tx-arrow-orb">↓</span>
          </div>

          <div class="tx-flow-slot is-receive">
            <div class="tx-slot-head">
              <span class="mini-label">You receive (simulated on-chain)</span>
              <span class="mono-sm muted">${escHtml(expUsd)}${escHtml(vsNavStr)}</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num loom-text">≈ ${fmtHype(expHype, 5)}</span>
              <span class="token-pill"><span class="token-dot dot-hype"></span>HYPE</span>
            </div>
            <div class="tx-slot-foot">
              <span>Min out <strong>${fmtHype(minHype, 5)} HYPE</strong> (-${slipPct}% slip)</span>
              <span class="loom-text">Direct native HYPE</span>
            </div>
          </div>
          ${gasRowHtml}
        </div>`;
    } else if (tx.action === "redeem") {
      const outputs = tx.expectedOutputs || [];
      const totalUsd = outputs.reduce((s, o) => s + Number(o.usd || 0), 0);
      const sym = tx.symbol || (tx.contractLabel || "").match(/\(([^)]+)\)/)?.[1] || "SHARES";
      flowCardHtml = `
        <div class="tx-flow-card">
          <div class="tx-flow-slot">
            <div class="tx-slot-head">
              <span class="mini-label">You redeem</span>
              <span class="mono-sm muted">In-kind exit</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num">${fmtUnits(tx.shares)}</span>
              <span class="token-pill"><span class="token-dot ${dotClassFor(sym)}"></span>${escHtml(sym)}</span>
            </div>
          </div>
          <div class="tx-flow-bridge" aria-hidden="true"><span class="tx-arrow-orb">↓</span></div>
          <div class="tx-flow-slot is-receive">
            <div class="tx-slot-head">
              <span class="mini-label">You receive directly</span>
              <span class="mono-sm muted">${totalUsd > 0 ? `≈ ${fmtUsd(totalUsd)}` : "Direct ERC-20"}</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num loom-text">${outputs.length} tokens</span>
              <span class="tag tag-safe">Incl. WHYPE</span>
            </div>
          </div>
          ${gasRowHtml}
        </div>`;
    } else {
      const healthyCount = (tx.healthyBits || []).length;
      flowCardHtml = `
        <div class="tx-flow-card">
          <div class="tx-flow-slot is-receive">
            <div class="tx-slot-head">
              <span class="mini-label">Permissionless Harvest</span>
              <span class="tag tag-safe">0 HYPE value</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num loom-text">${healthyCount} healthy leg${healthyCount === 1 ? "" : "s"}</span>
              <span class="mono-sm muted">mask ${escHtml(tx.safeMask)}</span>
            </div>
            <div class="tx-slot-foot"><span>${escHtml(tx.summary)}</span></div>
          </div>
          ${gasRowHtml}
        </div>`;
    }

    // 2. Compact Visual Basket Route / Expected Outputs Card
    let legsCardHtml = "";
    if (tx.action === "zapOut" && tx.legs && tx.legs.length) {
      legsCardHtml = `
        <div class="tx-route-card">
          <div class="tx-route-head">
            <span class="mini-label">Exit route → HYPE</span>
            <span class="mono-sm muted">${tx.legs.length} underlying legs</span>
          </div>
          <div class="tx-leg-list">
            ${tx.legs
              .map((leg) => {
                const rightTxt = leg.inKind
                  ? `${fmtUnits(leg.redeemedUnits)} returned in-kind`
                  : leg.expectedHype !== null && leg.expectedHype !== undefined
                  ? `${fmtUnits(leg.redeemedUnits)} → sim. ${fmtHype(leg.expectedHype, 4)} · min ${fmtHype(leg.minHype, 4)} HYPE`
                  : `${fmtUnits(leg.redeemedUnits)} → min ${fmtHype(leg.minHype, 4)} HYPE`;
                return `
                <div class="tx-leg-row">
                  <div class="tx-leg-main">
                    <div class="tx-leg-left">
                      <span class="tx-leg-sym">${escHtml(leg.symbol)}</span>
                      <span class="tx-leg-pill">${escHtml(compactRouteLabel(leg.route))}</span>
                    </div>
                    <span class="tx-leg-cap">${escHtml(rightTxt)}</span>
                  </div>
                </div>`;
              })
              .join("")}
          </div>
        </div>`;
    } else if (tx.legs && tx.legs.length) {
      const routeHeading = tx.action === "zapBatch" ? "Combined atomic legs" : "Basket route";
      const routeCountSub =
        tx.action === "zapBatch"
          ? `${tx.legs.length} legs across ${tx.basketCount || (tx.baskets || []).length} baskets`
          : `${tx.legs.length} underlying legs`;
      legsCardHtml = `
        <div class="tx-route-card">
          <div class="tx-route-head">
            <span class="mini-label">${routeHeading}</span>
            <span class="mono-sm muted">${routeCountSub}</span>
          </div>
          <div class="tx-leg-list">
            ${tx.legs
              .map((leg) => {
                const capText =
                  leg.simulatedHype !== null && leg.simulatedHype !== undefined
                    ? `sim. ${fmtHype(leg.simulatedHype, 3)} · max ${fmtHype(leg.maxHype, 3)} HYPE`
                    : `max ${fmtHype(leg.maxHype, 3)} HYPE`;
                const basketTag = leg.basket ? `<span class="tx-leg-basket-tag">${escHtml(leg.basket)}</span>` : "";
                return `
                <div class="tx-leg-row">
                  <div class="tx-leg-main">
                    <div class="tx-leg-left">
                      ${basketTag}
                      <span class="tx-leg-sym">${escHtml(leg.symbol)}</span>
                      <span class="tx-leg-pct">${Number(leg.weightPct).toFixed(1)}%</span>
                      <span class="tx-leg-pill">${escHtml(compactRouteLabel(leg.route))}</span>
                    </div>
                    <span class="tx-leg-cap">${escHtml(capText)}</span>
                  </div>
                  <div class="tx-leg-bar"><span style="width:${Math.min(100, Number(leg.weightPct || 0))}%"></span></div>
                </div>`;
              })
              .join("")}
          </div>
        </div>`;
    } else if (tx.expectedOutputs && tx.expectedOutputs.length) {
      legsCardHtml = `
        <div class="tx-route-card">
          <div class="tx-route-head">
            <span class="mini-label">Expected wallet outputs</span>
            <span class="mono-sm muted">${(Number(tx.slippageBps || 100) / 100).toFixed(1)}% min slippage</span>
          </div>
          <div class="tx-leg-list">
            ${tx.expectedOutputs
              .map(
                (out) => `
                <div class="tx-leg-row">
                  <div class="tx-leg-main">
                    <div class="tx-leg-left">
                      <span class="tx-leg-sym">${escHtml(out.symbol)}</span>
                      <span class="tx-leg-pill">min ${fmtUnits(out.minUnits)}</span>
                    </div>
                    <span class="tx-leg-cap">${fmtUnits(out.expectedUnits)} ${out.usd ? `· ${fmtUsd(out.usd)}` : ""}</span>
                  </div>
                </div>`
              )
              .join("")}
          </div>
        </div>`;
    }

    // 3. Contextual alerts + Harvest-before-Redeem/Sell CTA (only shown when atomic previewRedeem proves real rewards!)
    const contextualWarnings = (tx.warnings || []).filter(
      (w) => !/^Unspent HYPE above actual leg/i.test(w) && !/^Atomic 1-tx execution via Multicall3/i.test(w)
    );
    const warnHtml = contextualWarnings
      .map((w) => {
        const isHarvestWarn = /^Harvest before (redeeming|selling)/i.test(w);
        const harvestAction =
          isHarvestWarn && (tx.action === "redeem" || tx.action === "zapOut") && tx.canHarvestFirst
            ? `<div style="margin-top:8px;"><button type="button" class="tx-mini-btn harvest-first-btn" data-addr="${escHtml(tx.composite)}" data-sym="${escHtml(tx.symbol || "")}">Harvest rewards first →</button></div>`
            : "";
        return `<div class="tx-inline-note ${isHarvestWarn ? "is-warn" : ""}"><span class="tx-note-dot"></span><div><span>${escHtml(w)}</span>${harvestAction}</div></div>`;
      })
      .join("");

    // 4. Collapsible Single-Row Registry & ABI Verification Bar
    const shortContract = (tx.contractLabel || "Official Contract").replace(/^Official Montra\s+/i, "");
    const explorerAddrUrl = `https://elysium.kinetiq.xyz/explorer/address/${encodeURIComponent(tx.to)}`;
    const hasHex = Boolean(tx.data);
    const extraMetaRows =
      tx.action === "zapBatch" && tx.compositeZap
        ? `<div class="tx-meta-row">
            <span class="tx-meta-k">Underlying Zap</span>
            <span class="tx-meta-v">CompositeZapV3 · ${shortAddr(tx.compositeZap)}</span>
          </div>`
        : tx.action === "zapOut" && tx.needsApproval && tx.spender
        ? `<div class="tx-meta-row">
            <span class="tx-meta-k">Exact Spender</span>
            <span class="tx-meta-v">CompositeZapV3 (${shortAddr(tx.spender)}) · exact ${fmtUnits(tx.shares)} ${escHtml(tx.symbol || "")}</span>
          </div>`
        : "";
    const verifyHtml = `
      <details class="tx-verify-accordion">
        <summary class="tx-verify-summary">
          <span class="tx-verify-left">
            <span class="seal-dot"></span>
            <span class="tx-verify-title">Registry Verified</span>
            <span class="tx-verify-sub">${escHtml(shortContract)} · ${shortAddr(tx.to)}</span>
          </span>
          <span class="tx-verify-toggle">Details &amp; ABI ▾</span>
        </summary>
        <div class="tx-verify-body">
          <div class="tx-meta-row">
            <span class="tx-meta-k">Contract</span>
            <span class="tx-meta-v">
              <span>${shortAddr(tx.to)}</span>
              <button type="button" class="tx-mini-btn copy-addr-btn" data-copy="${escHtml(tx.to)}">Copy</button>
              <a href="${explorerAddrUrl}" target="_blank" rel="noopener noreferrer" class="tx-mini-btn">Explorer ↗</a>
            </span>
          </div>
          ${extraMetaRows}
          <div class="tx-meta-row">
            <span class="tx-meta-k">Recipient</span>
            <span class="tx-meta-v">${tx.recipient ? escHtml(shortAddr(tx.recipient)) : "Withheld in preview mode"}</span>
          </div>
          <div class="tx-meta-row">
            <span class="tx-meta-k">Gas Limit (1.5× + 150k)</span>
            <span class="tx-meta-v">${escHtml(limitGasTxt)} (est. ${escHtml(estGasTxt)})</span>
          </div>
          <div class="tx-meta-row">
            <span class="tx-meta-k">Registry Proof</span>
            <span class="tx-meta-v">${shortAddr(tx.registryProof)} · Elysium (99901)</span>
          </div>
          <div class="tx-meta-row">
            <span class="tx-meta-k">ABI Calldata</span>
            <span class="tx-meta-v">
              <span>${calldataBytes} bytes</span>
              ${hasHex ? `<button type="button" class="tx-mini-btn copy-data-btn">Copy hex</button>` : `<span class="muted">Connect wallet</span>`}
            </span>
          </div>
          ${hasHex ? `<pre class="tx-calldata-pre">${escHtml(tx.data)}</pre>` : ""}
        </div>
      </details>`;

    $("txDrawerBody").innerHTML = `
      ${extraControlsHtml}
      ${simBannerHtml}
      ${flowCardHtml}
      ${legsCardHtml}
      ${warnHtml}
      ${verifyHtml}
    `;

    // Bind interactive controls inside modal
    $("txDrawerBody").querySelectorAll(".retry-slip-btn").forEach((b) => {
      b.addEventListener("click", () => {
        if (txLocked()) return;
        const bps = Number(b.dataset.bps);
        if (!Number.isFinite(bps) || !state.drawerContext) return;
        const ctx = state.drawerContext;
        if (ctx.action === "zapOut") {
          openZapOutDrawer(ctx.compositeAddr, ctx.symbol, ctx.walletAddr, ctx.sharesPct || 100, bps);
          return;
        }
        state.slippageBps = bps;
        document.querySelectorAll("#slipTray .slip-btn").forEach((sBtn) => {
          sBtn.classList.toggle("is-active", Number(sBtn.dataset.slip) === bps);
        });
        syncSliderThumb($("slipTray"), ".tray-thumb", ".tray-btn.is-active");
        if (ctx.action === "zapBatch") {
          openAtomicZapBatchDrawer(ctx.steps, bps);
        } else if (state.txQueue.length > 0) {
          loadCurrentQueueStep(bps);
        } else {
          openSingleZapInDrawer(ctx.compositeAddr, ctx.symbol, ctx.hypeAmount, bps, Boolean(ctx.fromPlan), ctx.extraNote);
        }
      });
    });

    const switchRedeemBtn = $("txDrawerBody").querySelector(".switch-redeem-btn");
    if (switchRedeemBtn && tx.action === "zapOut") {
      switchRedeemBtn.addEventListener("click", () => {
        if (state.txSubmitting) return;
        openRedeemDrawer(tx.composite, tx.symbol, tx.wallet || state.connectedWallet, tx.sharesPct || 100);
      });
    }

    const harvestFirstBtn = $("txDrawerBody").querySelector(".harvest-first-btn");
    if (harvestFirstBtn) {
      harvestFirstBtn.addEventListener("click", () => {
        openHarvestDrawer(harvestFirstBtn.dataset.addr, harvestFirstBtn.dataset.sym);
      });
    }

    const copyAddrBtn = $("txDrawerBody").querySelector(".copy-addr-btn");
    if (copyAddrBtn) {
      copyAddrBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(tx.to);
          copyAddrBtn.textContent = "Copied";
          setTimeout(() => (copyAddrBtn.textContent = "Copy"), 1400);
        } catch {
          toast("Could not copy address.", "err");
        }
      });
    }
    const copyDataBtn = $("txDrawerBody").querySelector(".copy-data-btn");
    if (copyDataBtn && tx.data) {
      copyDataBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(tx.data);
          copyDataBtn.textContent = "Copied";
          setTimeout(() => (copyDataBtn.textContent = "Copy hex"), 1400);
        } catch {
          toast("Could not copy calldata.", "err");
        }
      });
    }

    const confirmBtn = $("confirmTxBtn");
    const stepSuffix = state.txQueue.length > 1 ? ` (${state.txQueueIdx + 1}/${state.txQueue.length})` : "";
    const verb = getTxActionVerb(tx);
    const stepAlreadyDone = state.txQueue.length > 0 && state.txQueueDone.has(state.txQueueIdx);

    if (stepAlreadyDone) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = `Confirmed ✓${stepSuffix}`;
    } else if (!isConnected) {
      confirmBtn.disabled = sim.routeOk === false;
      confirmBtn.textContent =
        sim.routeOk === false
          ? isLiquidityCap
            ? "Lower size — insufficient liquidity"
            : isExtremeImpact
            ? "Blocked — use Redeem in-kind"
            : "Raise slippage to simulate"
          : tx.action === "zapBatch"
          ? "Connect wallet to Atomic Zap"
          : `Connect wallet to ${verb.split(" ")[0]}${stepSuffix}`;
    } else if (!tx.signable || !tx.data || sim.ok === false) {
      confirmBtn.disabled = true;
      confirmBtn.textContent = sim.insufficientFunds
        ? "Insufficient HYPE balance"
        : isExtremeImpact
        ? "Blocked — use Redeem in-kind"
        : isLiquidityCap
        ? "Lower size — insufficient liquidity"
        : sim.routeOk === false
        ? "Simulation failed — raise slippage"
        : "Simulation failed";
    } else {
      confirmBtn.disabled = false;
      confirmBtn.textContent = `Confirm & ${verb}${stepSuffix}`;
    }
  }

  async function openHarvestDrawer(compositeAddr, symbol) {
    state.txQueue = [];
    state.txQueueAccount = null;
    state.drawerContext = { action: "harvest", compositeAddr, symbol };
    openDrawerShell("OFFICIAL MONTRA COMPOSITE", `Harvest Rewards · ${symbol}`, false);
    const reqId = ++state.drawerRequestId;
    try {
      const tx = await apiPost("/api/tx/harvest", {
        compositeAddress: compositeAddr,
        senderAddress: state.connectedWallet || null,
      });
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      renderDrawerPayload(tx);
    } catch (err) {
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      $("txDrawerBody").innerHTML = `<div class="notice-card sev-high"><div class="notice-title">Harvest unavailable</div><div class="notice-detail">${escHtml(err.message)}</div></div>`;
      $("confirmTxBtn").disabled = true;
      $("confirmTxBtn").textContent = "Unavailable";
    }
  }

  async function openRedeemDrawer(compositeAddr, symbol, walletAddr, sharesPct = 100) {
    state.txQueue = [];
    state.txQueueAccount = null;
    state.drawerContext = { action: "redeem", compositeAddr, symbol, walletAddr, sharesPct };
    openDrawerShell("OFFICIAL MONTRA COMPOSITE", `Redeem In-Kind · ${symbol}`, false);
    const reqId = ++state.drawerRequestId;
    try {
      const tx = await apiPost("/api/tx/redeem", {
        compositeAddress: compositeAddr,
        walletAddress: walletAddr,
        sharesPct,
        slippageBps: 100,
      });
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      const pctBar = `
        <div class="recessed-tray redeem-pct-tray" id="redeemPctPills">
          ${[25, 50, 100]
            .map((p) => `<button type="button" class="tray-btn ${p === sharesPct ? "is-active" : ""}" data-rpct="${p}">${p}% shares</button>`)
            .join("")}
        </div>`;
      renderDrawerPayload(tx, pctBar);
      document.querySelectorAll("#redeemPctPills button").forEach((b) => {
        b.addEventListener("click", () => {
          if (txLocked()) return;
          openRedeemDrawer(compositeAddr, symbol, walletAddr, Number(b.dataset.rpct));
        });
      });
    } catch (err) {
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      $("txDrawerBody").innerHTML = `<div class="notice-card sev-high"><div class="notice-title">Redeem preview unavailable</div><div class="notice-detail">${escHtml(err.message)}</div></div>`;
      $("confirmTxBtn").disabled = true;
      $("confirmTxBtn").textContent = "Unavailable";
    }
  }

  async function openZapOutDrawer(compositeAddr, symbol, walletAddr, sharesPct = 100, overrideSlippageBps = null) {
    if (!walletAddr) return;
    const usedSlippage = overrideSlippageBps !== null ? Number(overrideSlippageBps) : Number(state.slippageBps || 150);
    state.txQueue = [];
    state.txQueueAccount = null;
    state.drawerContext = {
      action: "zapOut",
      compositeAddr,
      symbol,
      walletAddr,
      sharesPct,
      slippageBps: usedSlippage,
    };
    openDrawerShell("OFFICIAL MONTRA COMPOSITEZAPV3 · ZAPOUT", `Sell ${symbol} → HYPE`, false);
    const reqId = ++state.drawerRequestId;
    try {
      const tx = await apiPost("/api/tx/zap-out", {
        compositeAddress: compositeAddr,
        walletAddress: walletAddr,
        sharesPct,
        slippageBps: usedSlippage,
      });
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      const step1Class = tx.needsApproval ? "is-active" : "is-done";
      const step1Dot = tx.needsApproval ? "1" : "✓";
      const step2Class = tx.needsApproval ? "" : "is-active";
      const stepBannerHtml = `
        <div class="tx-step-banner" aria-label="2-step exit progress">
          <div class="tx-step-chip ${step1Class}">
            <span class="tx-step-dot">${step1Dot}</span>
            <span>Approve exact ${escHtml(symbol)}</span>
          </div>
          <div class="tx-step-chip ${step2Class}">
            <span class="tx-step-dot">2</span>
            <span>Sell directly to HYPE</span>
          </div>
        </div>`;
      const controlsHtml = `
        <div class="tx-sell-controls">
          <div class="recessed-tray" id="zapOutPctPills" role="group" aria-label="Share percentage">
            ${[25, 50, 100]
              .map((p) => `<button type="button" class="tray-btn ${p === Number(sharesPct) ? "is-active" : ""}" data-zpct="${p}">${p}%</button>`)
              .join("")}
          </div>
          <div class="recessed-tray" id="zapOutSlipPills" role="group" aria-label="Exit slippage">
            ${[100, 150, 250, 500]
              .map((bps) => `<button type="button" class="tray-btn ${bps === usedSlippage ? "is-active" : ""}" data-zslip="${bps}">${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%</button>`)
              .join("")}
          </div>
        </div>`;
      renderDrawerPayload(tx, `${stepBannerHtml}${controlsHtml}`);
      document.querySelectorAll("#zapOutPctPills button").forEach((b) => {
        b.addEventListener("click", () => {
          if (txLocked()) return;
          openZapOutDrawer(compositeAddr, symbol, walletAddr, Number(b.dataset.zpct), usedSlippage);
        });
      });
      document.querySelectorAll("#zapOutSlipPills button").forEach((b) => {
        b.addEventListener("click", () => {
          if (txLocked()) return;
          openZapOutDrawer(compositeAddr, symbol, walletAddr, sharesPct, Number(b.dataset.zslip));
        });
      });
    } catch (err) {
      if (reqId !== state.drawerRequestId || !isDrawerOpen()) return;
      $("txDrawerBody").innerHTML = `<div class="notice-card sev-high"><div class="notice-title">Sell to HYPE unavailable</div><div class="notice-detail">${escHtml(err.message)}</div></div>`;
      $("confirmTxBtn").disabled = true;
      $("confirmTxBtn").textContent = "Unavailable";
    }
  }

  async function preSignLiveSimulate(tx, liveAcc) {
    // Live just-in-time eth_call + eth_estimateGas right before signing (per Montra /docs/integrate)
    const callObj = { from: liveAcc, to: tx.to, data: tx.data };
    if (tx.value && tx.value !== "0x0") callObj.value = tx.value;

    const r = await fetch(ELYSIUM_RPC_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "eth_call", params: [callObj, "latest"] },
        { jsonrpc: "2.0", id: 2, method: "eth_estimateGas", params: [callObj, "latest"] },
      ]),
    });
    const batch = await r.json();
    const byId = Object.fromEntries((Array.isArray(batch) ? batch : []).map((x) => [x.id, x]));
    const callRes = byId[1] || {};
    const gasRes = byId[2] || {};
    if (callRes.error) {
      return { ok: false, error: callRes.error };
    }
    let freshGasLimit = tx.gasLimit || null;
    if (gasRes.result && typeof gasRes.result === "string") {
      const est = parseInt(gasRes.result, 16);
      if (Number.isFinite(est) && est > 0) {
        const montraGas = Math.ceil(est * 1.5) + 150000;
        const bestGas = Math.max(montraGas, Number(tx.gasLimitDec || 0));
        freshGasLimit = "0x" + bestGas.toString(16);
      }
    }
    return { ok: true, gasLimit: freshGasLimit };
  }

  async function waitForTxReceipt(txHash, eth, timeoutMs = 90000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      let receipt = null;
      try {
        if (eth) receipt = await eth.request({ method: "eth_getTransactionReceipt", params: [txHash] });
      } catch {
        // Fallback directly to Elysium public RPC
      }
      if (!receipt) {
        try {
          const r = await fetch(ELYSIUM_RPC_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionReceipt", params: [txHash] }),
          });
          const j = await r.json().catch(() => ({}));
          receipt = j.result || null;
        } catch {
          // Retry next tick
        }
      }
      if (receipt && receipt.blockNumber) return receipt;
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return null;
  }

  async function executePendingTx() {
    if (state.txSubmitting || !state.pendingTx) return;
    const btn = $("confirmTxBtn");

    // 1. If disconnected, connect wallet, sync holdings + rebalanced plan, and rebuild queue/calldata — NEVER send preview!
    if (!state.connectedWallet) {
      btn.disabled = true;
      btn.textContent = "Connecting & syncing…";
      $("txDrawerStatus").textContent = "Connecting wallet & syncing holdings…";
      await connectWallet({ skipAutoRebuild: true });
      if (!state.connectedWallet) {
        if (state.pendingTx) renderDrawerPayload(state.pendingTx);
        return;
      }
      await rebuildOpenDrawerForActiveAccount({ syncFromPlan: true });
      toast("Wallet synced & transaction rebuilt for your portfolio. Review & click Confirm to sign.", "info");
      return;
    }

    const eth = window.ethereum;
    if (!eth) {
      toast("No injected wallet found.", "err");
      return;
    }

    // 2. Verify live active extension account RIGHT BEFORE signing (prevents Account A/B mismatch & 0x000…0001!)
    let liveAcc = null;
    try {
      const liveAccounts = await eth.request({ method: "eth_accounts" });
      liveAcc = liveAccounts && liveAccounts.length ? liveAccounts[0] : null;
    } catch {
      liveAcc = state.connectedWallet;
    }
    if (!liveAcc) {
      state.connectedWallet = null;
      updateConnectButtons();
      await rebuildOpenDrawerForActiveAccount();
      toast("Wallet locked or disconnected. Reconnect to continue.", "err");
      return;
    }

    const tx = state.pendingTx;
    const recipientMismatch = tx.recipient && tx.recipient.toLowerCase() !== liveAcc.toLowerCase();
    const senderMismatch = tx.sender && tx.sender.toLowerCase() !== liveAcc.toLowerCase();
    const stateMismatch = state.connectedWallet.toLowerCase() !== liveAcc.toLowerCase();
    const zeroTarget = !tx.to || /^0x0{39}[01]$/i.test(tx.to);

    if (zeroTarget || !tx.signable || !tx.data || recipientMismatch || senderMismatch || stateMismatch) {
      state.connectedWallet = liveAcc;
      updateConnectButtons();
      await syncConnectedWalletData(liveAcc, state.activeTab === "xray");
      await rebuildOpenDrawerForActiveAccount({ syncFromPlan: true });
      toast("Active account or payload changed — rebuilt fresh transaction for your live wallet. Review & confirm again.", "info");
      return;
    }

    // 3. Block stale quotes using LOCAL browser receipt time (immune to PC-vs-server clock skew!)
    const elapsedMs = Date.now() - Number(tx._receivedAt || Date.now());
    if (elapsedMs >= 120000) {
      $("txDrawerStatus").textContent = "Quote expired — refreshing deadline & live simulation…";
      await rebuildOpenDrawerForActiveAccount();
      toast("Quote expired — refreshed with a new 10-minute deadline & live simulation. Review & confirm again.", "info");
      return;
    }

    state.txSubmitting = true;
    btn.disabled = true;
    btn.textContent = "Re-simulating live…";
    $("txDrawerStatus").textContent = "Running just-in-time Elysium simulation before signing…";
    const stepIdxAtSubmit = state.txQueueIdx;
    const reqIdAtSubmit = state.drawerRequestId;
    const ctxAtSubmit = state.drawerContext || {};
    let broadcasted = false;

    try {
      await ensureElysiumNetwork(eth);

      // 4. Just-in-time live eth_call + eth_estimateGas right before signing (Montra /docs/integrate)
      let freshGasLimit = tx.gasLimit || null;
      try {
        const jitSim = await preSignLiveSimulate(tx, liveAcc);
        if (!jitSim.ok) {
          state.txSubmitting = false;
          await rebuildOpenDrawerForActiveAccount();
          toast("Pre-sign simulation reverted — pool state or deadline changed. Updated simulation shown.", "err");
          return;
        }
        if (jitSim.gasLimit) freshGasLimit = jitSim.gasLimit;
      } catch {
        // If direct browser CORS/RPC call fails transiently, fall back to backend fresh rebuild if > 30s local elapsed
        if (elapsedMs >= 30000) {
          state.txSubmitting = false;
          await rebuildOpenDrawerForActiveAccount();
          toast("Refreshed quote via live backend simulation. Review & confirm again.", "info");
          return;
        }
      }

      btn.textContent = "Awaiting signature…";
      $("txDrawerStatus").textContent = "Awaiting wallet signature…";
      const txParams = {
        from: liveAcc,
        to: tx.to,
        data: tx.data,
        value: tx.value || "0x0",
      };
      if (freshGasLimit) txParams.gas = freshGasLimit;

      ctxAtSubmit.sent = true;
      const txHash = await eth.request({
        method: "eth_sendTransaction",
        params: [txParams],
      });
      broadcasted = true;

      const txLink = `<a href="https://elysium.kinetiq.xyz/explorer/tx/${escHtml(txHash)}" target="_blank" rel="noopener noreferrer" style="text-decoration:underline;color:#45e3b0;">View on Elysium Explorer ↗</a>`;
      btn.textContent = "Confirming on-chain…";
      $("txDrawerStatus").innerHTML = `Submitted — waiting for Elysium block confirmation… ${txLink}`;
      toast(`Broadcasted ${shortAddr(txHash)} — waiting for confirmation…`, "info");

      const receipt = await waitForTxReceipt(txHash, eth, 90000);
      if (reqIdAtSubmit !== state.drawerRequestId || !isDrawerOpen()) {
        state.txSubmitting = false;
        return;
      }

      if (receipt && receipt.status === "0x1") {
        btn.disabled = true;
        state.txSubmitting = false;
        const nowAcc = state.connectedWallet ? state.connectedWallet.toLowerCase() : null;
        const switchedAcc = Boolean(nowAcc && nowAcc !== liveAcc.toLowerCase());

        if (tx.action === "zapOut" && tx.step === "approve") {
          const ctxSnap = state.drawerContext ? { ...state.drawerContext } : null;
          $("txDrawerStatus").innerHTML = `Step 1/2 Approved! Loading Step 2/2 (Sell ${escHtml(tx.symbol || "")} → HYPE)… ${txLink}`;
          toast(`Approved exact ${tx.symbol || "shares"}! Preparing Step 2/2 (Sell → HYPE)…`, "ok");
          btn.textContent = "Approved ✓ — Step 2/2…";
          if (ctxSnap && ctxSnap.action === "zapOut" && !switchedAcc) {
            setTimeout(() => {
              if (reqIdAtSubmit !== state.drawerRequestId || !isDrawerOpen() || state.txSubmitting) return;
              openZapOutDrawer(ctxSnap.compositeAddr, ctxSnap.symbol, liveAcc, ctxSnap.sharesPct || 100, ctxSnap.slippageBps);
            }, 900);
          }
        } else {
          $("txDrawerStatus").innerHTML = `Confirmed on Elysium! ${txLink}`;
          toast(`Confirmed on-chain: ${shortAddr(txHash)}`, "ok");
          btn.textContent = "Confirmed ✓";

          // Refresh wallet holdings in background
          if (nowAcc && !switchedAcc) syncConnectedWalletData(liveAcc, state.activeTab === "xray");

          // Mark step ✓ ONLY after on-chain receipt status === 0x1!
          if (state.txQueue.length > 0) {
            state.txQueueAccount = liveAcc.toLowerCase();
            state.txQueueDone.add(stepIdxAtSubmit);
            renderQueueStepper();
            const nextIdx = state.txQueue.findIndex((_, i) => !state.txQueueDone.has(i));
            if (nextIdx !== -1 && !switchedAcc) {
              setTimeout(() => {
                if (reqIdAtSubmit !== state.drawerRequestId || !isDrawerOpen() || state.txSubmitting) return;
                state.txQueueIdx = nextIdx;
                loadCurrentQueueStep();
              }, 1100);
            }
          }
        }
      } else if (receipt && receipt.status === "0x0") {
        $("txDrawerStatus").innerHTML = `Transaction reverted on-chain. ${txLink}`;
        toast("Transaction reverted on Elysium. Try increasing slippage.", "err");
        ctxAtSubmit.sent = false;
        state.txSubmitting = false;
        btn.disabled = false;
        btn.textContent = "Retry transaction";
      } else {
        // Still pending after 90s: do NOT re-enable send to prevent accidental double-spend!
        $("txDrawerStatus").innerHTML = `Still pending on Elysium — check Explorer before retrying. ${txLink}`;
        btn.disabled = true;
        btn.textContent = "Pending on-chain…";
        state.txSubmitting = false;
      }
    } catch (err) {
      state.txSubmitting = false;
      if (broadcasted) return;
      ctxAtSubmit.sent = false;
      if (reqIdAtSubmit !== state.drawerRequestId || !isDrawerOpen()) return;
      $("txDrawerStatus").textContent = err.message || "Transaction rejected.";
      toast(err.message || "Transaction canceled.", "err");
      if (state.pendingTx && state.pendingTx.signable) {
        btn.disabled = false;
        const stepSuffix = state.txQueue.length > 1 ? ` (${state.txQueueIdx + 1}/${state.txQueue.length})` : "";
        const verb = getTxActionVerb(tx);
        btn.textContent = `Confirm & ${verb}${stepSuffix}`;
      }
    }
  }

  function setBudgetInvalidUI(message) {
    state.budgetValid = false;
    state.mixPlanRequestId += 1;
    document.querySelectorAll("#budgetTray [data-budget]").forEach((p) => p.classList.remove("is-active"));
    const thumb = $("budgetTray") && $("budgetTray").querySelector(".tray-thumb");
    if (thumb) thumb.classList.remove("is-ready");
    if ($("budgetUsdInline")) $("budgetUsdInline").textContent = message;
    if ($("batchSummaryLine")) $("batchSummaryLine").textContent = message;
    if ($("zapAllBtn")) $("zapAllBtn").disabled = true;
    document.querySelectorAll("#allocCardsList .zap-in-trigger").forEach((b) => {
      b.disabled = true;
    });
  }

  // =========================================================================
  // EVENT WIRING & INITIALIZATION
  // =========================================================================
  function bindEvents() {
    document.querySelectorAll(".nav-tab").forEach((btn) => btn.addEventListener("click", () => switchTab(btn.dataset.tab)));
    $("brandHome").addEventListener("click", (e) => {
      e.preventDefault();
      switchTab("mix");
    });

    $("connectWalletBtn").addEventListener("click", () => connectWallet());
    $("xrayConnectBtn").addEventListener("click", async () => {
      if (state.connectedWallet) {
        $("walletAddressInput").value = state.connectedWallet;
        await inspectWalletAddress(state.connectedWallet, true);
      } else {
        await connectWallet();
      }
    });

    let budgetTimer = null;
    $("budgetInput").addEventListener("input", (e) => {
      clearTimeout(budgetTimer);
      const raw = String(e.target.value || "").trim();
      const val = parseFloat(raw);
      if (!raw || !Number.isFinite(val) || val < 0.01) {
        setBudgetInvalidUI(!raw || val === 0 ? "Enter HYPE amount (min 0.01)" : "Min budget: 0.01 HYPE");
        return;
      }
      state.budgetValid = true;
      state.budgetHype = val;
      state.mixPlanRequestId += 1;
      document.querySelectorAll("#budgetTray [data-budget]").forEach((p) => {
        p.classList.toggle("is-active", Number(p.dataset.budget) === val);
      });
      syncSliderThumb($("budgetTray"), ".tray-thumb", ".tray-btn.is-active");
      const local = computePlanLocally();
      if (local) {
        state.plan = local;
        renderMixPlan(local);
      }
      budgetTimer = setTimeout(loadMixPlan, 220);
    });

    document.querySelectorAll("#budgetTray [data-budget]").forEach((btn) => {
      btn.addEventListener("click", () => {
        clearTimeout(budgetTimer);
        const val = Number(btn.dataset.budget);
        state.budgetValid = true;
        state.budgetHype = val;
        $("budgetInput").value = String(val);
        document.querySelectorAll("#budgetTray [data-budget]").forEach((p) => p.classList.toggle("is-active", p === btn));
        syncSliderThumb($("budgetTray"), ".tray-thumb", ".tray-btn.is-active");
        loadMixPlan();
      });
    });

    document.querySelectorAll("#modeTray [data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        clearTimeout(budgetTimer);
        state.mode = btn.dataset.mode;
        document.querySelectorAll("#modeTray [data-mode]").forEach((b) => b.classList.toggle("is-active", b === btn));
        syncSliderThumb($("modeTray"), ".tray-thumb", ".tray-btn.is-active");
        if (state.budgetValid) loadMixPlan();
      });
    });

    document.querySelectorAll("#slipTray .slip-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.slippageBps = Number(btn.dataset.slip);
        document.querySelectorAll("#slipTray .slip-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
        syncSliderThumb($("slipTray"), ".tray-thumb", ".tray-btn.is-active");
        if (state.budgetValid) loadMixPlan();
      });
    });

    document.querySelectorAll("#loomViewTray [data-lview]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.loomView = btn.dataset.lview;
        document.querySelectorAll("#loomViewTray [data-lview]").forEach((b) => b.classList.toggle("is-active", b === btn));
        syncSliderThumb($("loomViewTray"), ".tray-thumb", ".tray-btn.is-active");
        if (state.plan) renderMixLoomDiagram(state.plan);
      });
    });

    $("includeExistingToggle").addEventListener("change", (e) => {
      state.includeExistingInPlan = e.target.checked;
      if (state.budgetValid) loadMixPlan();
    });

    if ($("clearRebalanceBtn")) {
      $("clearRebalanceBtn").addEventListener("click", () => {
        state.rebalanceSource =
          state.connectedWallet && state.ownWalletData && state.ownWalletData.positionCount > 0 ? "own" : null;
        updateWalletRebalanceRibbon();
        if (state.budgetValid) loadMixPlan();
      });
    }

    $("zapAllBtn").addEventListener("click", () => {
      if (!state.budgetValid) return;
      triggerImpactSheen($("zapAllBtn"));
      openBatchZapQueue();
    });

    $("addressLookupForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const addr = $("walletAddressInput").value.trim();
      const isOwn = Boolean(state.connectedWallet && state.connectedWallet.toLowerCase() === addr.toLowerCase());
      inspectWalletAddress(addr, isOwn);
    });

    $("clearWalletViewBtn").addEventListener("click", clearWalletView);
    $("rebalanceFromXrayBtn").addEventListener("click", () => {
      if (!state.inspectedWalletData || state.inspectedWalletData.positionCount === 0) {
        switchTab("mix");
        return;
      }
      const isOwn = Boolean(
        state.connectedWallet &&
          state.inspectedAddress &&
          state.connectedWallet.toLowerCase() === state.inspectedAddress.toLowerCase()
      );
      state.rebalanceSource = isOwn ? "own" : "inspected";
      state.includeExistingInPlan = true;
      $("includeExistingToggle").checked = true;
      switchTab("mix");
      if (state.budgetValid) loadMixPlan();
    });
    $("goPlanFromZeroBtn").addEventListener("click", () => switchTab("mix"));

    document.querySelectorAll("#flowFilters .tray-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.flowFilter = btn.dataset.filter;
        state.flowPage = 1;
        document.querySelectorAll("#flowFilters .tray-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
        syncSliderThumb($("flowFilters"), ".tray-thumb", ".tray-btn.is-active");
        renderFlowTable();
      });
    });

    $("copyBotCmdBtn").addEventListener("click", async () => {
      const cmd = $("botCmdBlock").textContent.trim();
      try {
        await navigator.clipboard.writeText(cmd);
        toast("API curl command copied.", "ok");
      } catch {
        toast("Copy manually from the code box.", "info");
      }
    });

    $("closeTxDrawer").addEventListener("click", closeTxDrawer);
    $("cancelTxBtn").addEventListener("click", closeTxDrawer);
    if ($("nextQueueBtn")) {
      $("nextQueueBtn").addEventListener("click", () => {
        if (!state.txQueue.length || state.txSubmitting) return;
        state.txQueueIdx = (state.txQueueIdx + 1) % state.txQueue.length;
        loadCurrentQueueStep();
      });
    }
    $("confirmTxBtn").addEventListener("click", executePendingTx);
    $("txDrawerBackdrop").addEventListener("click", (e) => {
      if (e.target === $("txDrawerBackdrop")) closeTxDrawer();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && isDrawerOpen()) closeTxDrawer();
    });

    window.addEventListener("resize", () => requestAnimationFrame(syncAllThumbs));

    if (window.ethereum && window.ethereum.on) {
      window.ethereum.on("accountsChanged", async (accs) => {
        const nextAcc = accs && accs.length ? accs[0] : null;
        // Ignore duplicate accountsChanged events for the SAME account (prevents re-enabling Confirm mid-sign!)
        if (nextAcc && state.connectedWallet && nextAcc.toLowerCase() === state.connectedWallet.toLowerCase()) {
          return;
        }
        if (!nextAcc && !state.connectedWallet) return;

        state.connectedWallet = nextAcc;
        state.ownWalletData = null;
        if (!nextAcc && state.rebalanceSource === "own") state.rebalanceSource = null;
        updateConnectButtons();

        if (nextAcc) {
          const shouldShowInXray = state.activeTab === "xray" || !state.inspectedAddress;
          await syncConnectedWalletData(nextAcc, shouldShowInXray);
        } else {
          if (state.inspectedAddress && state.inspectedWalletData) {
            renderWalletXray(state.inspectedWalletData, false);
          }
          updateWalletRebalanceRibbon();
          if (state.budgetValid) await loadMixPlan();
        }

        // Rebuild open modal AFTER wallet holdings + plan finish syncing so queue & recipient match the new account!
        if (isDrawerOpen()) {
          const rebuilt = await rebuildOpenDrawerForActiveAccount({ syncFromPlan: true });
          if (nextAcc && rebuilt !== false) toast(`Switched to ${shortAddr(nextAcc)} — rebuilt checkout transaction & split.`, "info");
        }
      });
      window.ethereum.on("chainChanged", (hexId) => {
        state.connectedChainId = parseInt(hexId, 16);
      });
    }
  }

  async function init() {
    bindEvents();
    requestAnimationFrame(syncAllThumbs);
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => requestAnimationFrame(syncAllThumbs));
    }
    await Promise.all([loadOverview(), loadMixPlan()]);
    loadFlowFeed();
    setInterval(() => {
      if (state.activeTab === "flow" && !document.hidden) loadFlowFeed({ background: true });
    }, 30000);
  }

  document.addEventListener("DOMContentLoaded", init);
})();
