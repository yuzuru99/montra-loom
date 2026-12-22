/* Montra Loom v5 — Original Optical-Weave Identity + Centered DeFi Checkout + Market Flow
 * - Typography: Sora (Display) + Manrope (UI) + JetBrains Mono (Numerals)
 * - Semantic Palette: Elysium Jade (#45e3b0) + Cobalt (#7da2ff) + Coral Overlap (#ff7f6b)
 * - Motion: Emil Kowalski swift-out curves, spring sliding thumbs, rolling numbers, luminous Sakuga SVG pulses
 */

(() => {
  "use strict";

  const ELYSIUM_CHAIN_ID_DEC = 99901;
  const ELYSIUM_CHAIN_ID_HEX = "0x1863d";
  const ELYSIUM_CHAIN_PARAMS = {
    chainId: ELYSIUM_CHAIN_ID_HEX,
    chainName: "Elysium Mainnet",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: ["https://rpc.montramarkets.xyz"],
    blockExplorerUrls: ["https://elysium.kinetiq.xyz/explorer"],
  };

  const state = {
    activeTab: "mix",
    overview: null,
    plan: null,
    flow: null,
    flowFilter: "all",

    budgetHype: 10,
    mode: "anti_overlap",
    slippageBps: 150,
    customWeights: { BEDROCK: 30, MEGACAP: 25, COMPUTE: 30, ELON: 15 },
    includeExistingInPlan: true,

    connectedWallet: null,
    connectedChainId: null,
    inspectedAddress: null,
    walletData: null,

    pendingTx: null,
    txQueue: [],
    txQueueIdx: 0,
    txQueueDone: new Set(),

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
    }, 3400);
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
    if (!res.ok) throw new Error(data.detail || `Request failed (${res.status})`);
    return data;
  }

  async function apiPost(path, payload) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `Request failed (${res.status})`);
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
    if (tab === "flow" && !state.flow) loadFlowFeed();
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

  // =========================================================================
  // OVERVIEW & MIX PLANNER
  // =========================================================================
  async function loadOverview() {
    try {
      const ov = await apiGet("/api/overview");
      state.overview = ov;

      if ($("blockDisplay")) $("blockDisplay").textContent = `#${Number(ov.registry.blockNumber).toLocaleString("en-US")}`;
      if ($("chainDot")) $("chainDot").classList.toggle("is-warn", !ov.registry.verifiedOnChain);
      if ($("footerRegistryProof")) {
        $("footerRegistryProof").textContent = `Registry ${shortAddr(ov.registry.registry)} · ${ov.ecosystem.totalComposites} Composites · Zero Intermediary Risk`;
      }

      const mh = ov.marketHours;
      if ($("marketHoursInline")) $("marketHoursInline").textContent = `${mh.label} (${mh.nyTime})`;
      if ($("metricMarketStatus")) {
        $("metricMarketStatus").textContent = mh.isRegularOpen ? "Open" : mh.status === "extended" ? "Extended" : "Closed";
        $("metricMarketStatus").className = `ledger-value ${mh.isRegularOpen ? "loom-text" : "cobalt-text"}`;
      }
      if ($("metricMarketTime")) $("metricMarketTime").textContent = mh.nyTime;

      renderPairwiseCompactChips(ov.pairwiseOverlap || []);
      renderPublicWalletChips(ov.publicWallets || []);
    } catch (err) {
      toast(`Could not load Elysium overview: ${err.message}`, "err");
    }
  }

  function renderPairwiseCompactChips(pairs) {
    const el = $("pairwiseCompactChips");
    if (!el) return;
    if (!pairs.length) {
      el.innerHTML = `<span class="tag tag-safe">No shared legs</span>`;
      return;
    }
    el.innerHTML = pairs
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
        inspectWalletAddress(addr, false);
      });
    });
  }

  function updateWalletRebalanceRibbon() {
    const ribbon = $("walletRebalanceRibbon");
    if (!ribbon) return;
    const activeAddr = state.connectedWallet || state.inspectedAddress;
    if (!activeAddr || !state.walletData || state.walletData.positionCount === 0) {
      ribbon.classList.add("is-hidden");
      return;
    }
    ribbon.classList.remove("is-hidden");
    const isOwn = state.connectedWallet && activeAddr.toLowerCase() === state.connectedWallet.toLowerCase();
    $("rebalanceBadge").textContent = isOwn ? "Your Wallet" : "Read-Only Wallet";
    $("rebalanceRibbonText").textContent = `Optimize this ${state.budgetHype} HYPE split on top of ${shortAddr(activeAddr)} (${fmtUsd(state.walletData.totalPortfolioUsd)} held).`;
  }

  function computePlanLocally() {
    if (!state.overview || !state.overview.flagships || !state.overview.flagships.length) return null;
    const flagships = [...state.overview.flagships];
    const order = ["BEDROCK", "MEGACAP", "COMPUTE", "ELON"];
    flagships.sort((a, b) => (order.indexOf(a.symbol) === -1 ? 99 : order.indexOf(a.symbol)) - (order.indexOf(b.symbol) === -1 ? 99 : order.indexOf(b.symbol)));
    const bySym = Object.fromEntries(flagships.map((f) => [f.symbol, f]));
    const syms = flagships.map((f) => f.symbol);
    const hypeUsd = Number(state.overview.hypeUsd || 0);
    const budgetHype = Math.max(0.1, Number(state.budgetHype || 10));
    const budgetUsd = budgetHype * hypeUsd;

    const existingUsdByTok = {};
    let existingTotalUsd = 0;
    const activeAddr = state.connectedWallet || state.inspectedAddress;
    const useExisting = Boolean(state.includeExistingInPlan && activeAddr && state.walletData && state.walletData.positionCount > 0);
    if (useExisting) {
      existingTotalUsd = Number(state.walletData.totalPortfolioUsd || 0);
      (state.walletData.underlying || []).forEach((u) => {
        existingUsdByTok[u.symbol] = (existingUsdByTok[u.symbol] || 0) + Number(u.usd || 0);
      });
    }

    const isEq = (s) => (s || "").startsWith("EQ") || ((s || "").startsWith("w") && (s || "").endsWith("x") && s.length >= 4);

    function evalWeights(wMap) {
      const comb = { ...existingUsdByTok };
      const tot = existingTotalUsd + budgetUsd;
      syms.forEach((sym) => {
        const w = wMap[sym] || 0;
        if (w <= 0) return;
        const allocUsd = budgetUsd * w;
        (bySym[sym].legs || []).forEach((l) => {
          comb[l.symbol] = (comb[l.symbol] || 0) + allocUsd * (l.weightPct / 100);
        });
      });
      let hhi = 0;
      let cryptoPct = 0;
      let equityPct = 0;
      Object.entries(comb).forEach(([tok, u]) => {
        const pct = tot > 0 ? (u / tot) * 100 : 0;
        hhi += pct * pct;
        if (isEq(tok)) equityPct += pct;
        else cryptoPct += pct;
      });
      return { hhi, cryptoPct, equityPct };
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
            const { hhi, cryptoPct, equityPct } = evalWeights(cand);
            let penalty = 0;
            if (state.mode === "balanced") penalty = Math.pow(cryptoPct - 50, 2) * 0.9;
            else if (state.mode === "crypto_core" && cryptoPct < 55) penalty = Math.pow(55 - cryptoPct, 2) * 3.0;
            else if (state.mode === "ai_tech" && equityPct < 70) penalty = Math.pow(70 - equityPct, 2) * 3.0;
            const dust = Object.values(cand).filter((v) => v > 0 && v < 0.1).length * 18;
            const score = hhi + penalty + dust;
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
    const allocations = syms.map((sym) => {
      const comp = bySym[sym];
      const w = chosen[sym] || 0;
      const allocHype = budgetHype * w;
      const allocUsd = budgetUsd * w;
      const estShares = comp.navHype > 0 && allocHype > 0 ? allocHype / comp.navHype : 0;
      const prem = comp.premiumBps;
      const depth = comp.depthHype || 0;
      let routeRec = "Zap In via CompositeZapV3";
      if (allocHype <= 0) routeRec = "Skipped (0%)";
      else if (prem !== null && prem !== undefined && prem <= 20 && depth >= Math.max(1, allocHype * 0.8)) {
        routeRec = "Pool favorable (or Zap In)";
      }
      return {
        symbol: sym,
        name: comp.name,
        address: comp.address,
        weightPct: Number((w * 100).toFixed(1)),
        allocationHype: Number(allocHype.toFixed(4)),
        allocationUsd: Number(allocUsd.toFixed(2)),
        navHype: comp.navHype,
        navUsd: comp.navUsd,
        estimatedShares: Number(estShares.toFixed(6)),
        premiumBps: prem,
        depthHype: depth,
        hasEquityLegs: comp.hasEquityLegs,
        routeRecommendation: routeRec,
        montraUrl: comp.montraUrl,
      };
    });

    return {
      mode: state.mode,
      budgetHype: Number(budgetHype.toFixed(4)),
      budgetUsd: Number(budgetUsd.toFixed(2)),
      hypeUsd,
      slippageBps: state.slippageBps,
      existingWallet: useExisting ? { wallet: activeAddr, existingUsd: existingTotalUsd } : null,
      allocations,
      plannedExposure: planned,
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
    const localPlan = computePlanLocally();
    if (localPlan) {
      state.plan = localPlan;
      renderMixPlan(localPlan);
    }

    const activeAddr = state.connectedWallet || state.inspectedAddress;
    const useWallet =
      state.includeExistingInPlan && activeAddr && state.walletData && state.walletData.positionCount > 0
        ? activeAddr
        : null;

    try {
      const plan = await apiPost("/api/plan", {
        budgetHype: state.budgetHype,
        mode: state.mode,
        customWeights: state.mode === "custom" ? state.customWeights : null,
        walletAddress: useWallet,
        slippageBps: state.slippageBps,
      });
      state.plan = plan;
      renderMixPlan(plan);
    } catch (err) {
      if (!localPlan) toast(`Mix Planner error: ${err.message}`, "err");
    }
  }

  function renderMixPlan(plan) {
    animateMetric("metricPlannedBudget", plan.budgetHype, (v) => `${fmtNum(v, 2)} HYPE`);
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

    const isCustom = state.mode === "custom";
    const activeCount = plan.allocations.filter((a) => a.allocationHype > 0).length;
    if ($("allocCustomSumNote")) {
      if (isCustom) {
        const rawSum = Object.values(state.customWeights).reduce((s, v) => s + Number(v || 0), 0);
        $("allocCustomSumNote").textContent = `Raw sum: ${rawSum}% (auto-normalized)`;
      } else {
        $("allocCustomSumNote").textContent = `${activeCount} active flagship${activeCount === 1 ? "" : "s"}`;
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

        const actionBtns = skipped
          ? `<span class="mono-sm muted">0%</span>`
          : `<button type="button" class="btn-zap-pill zap-in-trigger"
                data-addr="${escHtml(a.address)}"
                data-sym="${escHtml(a.symbol)}"
                data-hype="${a.allocationHype}">Zap In</button>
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
              <span><strong>${fmtNum(a.allocationHype, 3)} HYPE</strong> · ${fmtUsd(a.allocationUsd)}</span>
              <span>${skipped ? "—" : `≈ ${fmtNum(a.estimatedShares, 3)} sh`}</span>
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
        triggerImpactSheen(btn);
        openSingleZapInDrawer(btn.dataset.addr, btn.dataset.sym, Number(btn.dataset.hype));
      });
    });

    cardsEl.querySelectorAll(".inline-custom-range").forEach((slider) => {
      slider.addEventListener("input", () => {
        state.customWeights[slider.dataset.sym] = Number(slider.value);
        const local = computePlanLocally();
        if (local) {
          state.plan = local;
          updateMixVisualsWithoutRebuildingSliders(local);
        }
      });
      slider.addEventListener("change", () => loadMixPlan());
    });

    if ($("batchSummaryLine")) {
      $("batchSummaryLine").textContent = `${activeCount} basket${activeCount === 1 ? "" : "s"} · ${fmtNum(plan.budgetHype, 2)} HYPE (${fmtUsd(plan.budgetUsd)})`;
    }
    if ($("zapAllBtn")) $("zapAllBtn").disabled = activeCount === 0;

    const leftBaskets = plan.allocations.map((a) => ({
      symbol: a.symbol,
      weightPct: a.weightPct,
      subLabel: `${fmtNum(a.allocationHype, 2)} HYPE`,
    }));
    const captionLeft = plan.existingWallet
      ? `Rebalancing on top of ${shortAddr(plan.existingWallet.wallet)}`
      : `${fmtNum(plan.budgetHype, 2)} HYPE woven across ${activeCount} flagships`;
    renderLoomSVG($("mixLoomStage"), leftBaskets, exp.underlying, captionLeft, "Coral = overlapping leg", "#allocCardsList .alloc-card");
    updateWalletRebalanceRibbon();
  }

  function updateMixVisualsWithoutRebuildingSliders(plan) {
    const exp = plan.plannedExposure;
    const cmp = plan.comparisonVsNaive;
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
        metricsEl.innerHTML = `<span><strong>${fmtNum(a.allocationHype, 3)} HYPE</strong> · ${fmtUsd(a.allocationUsd)}</span><span>${a.allocationHype <= 0 ? "—" : `≈ ${fmtNum(a.estimatedShares, 3)} sh`}</span>`;
      }
      const btn = card.querySelector(".zap-in-trigger");
      if (btn) btn.dataset.hype = String(a.allocationHype);
    });

    const leftBaskets = plan.allocations.map((a) => ({
      symbol: a.symbol,
      weightPct: a.weightPct,
      subLabel: `${fmtNum(a.allocationHype, 2)} HYPE`,
    }));
    renderLoomSVG($("mixLoomStage"), leftBaskets, exp.underlying, `Custom ${fmtNum(plan.budgetHype, 2)} HYPE mix`, `HHI ${exp.hhi.toFixed(0)} vs ${cmp.naiveHhi.toFixed(0)}`, "#allocCardsList .alloc-card");
  }

  // =========================================================================
  // WALLET X-RAY
  // =========================================================================
  async function inspectWalletAddress(address, isConnectedOwnWallet) {
    const clean = (address || "").trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(clean)) {
      toast("Enter a valid 42-character Elysium 0x address.", "err");
      return;
    }

    state.inspectedAddress = clean;
    $("xrayIdleState").classList.add("is-hidden");
    $("xrayResults").classList.remove("is-hidden");
    $("xrayLoomStage").innerHTML = `<div class="loading-skeleton">Scanning all Montra Composites via Multicall3 + previewRedeem…</div>`;
    $("xrayPositionsCards").innerHTML = `<div class="loading-skeleton">Reading live balances…</div>`;

    try {
      const data = await apiGet(`/api/wallet/${clean}`);
      state.walletData = data;
      renderWalletXray(data, isConnectedOwnWallet);
      updateWalletRebalanceRibbon();
      if (state.includeExistingInPlan && data.positionCount > 0) loadMixPlan();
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
      ? `Connected as ${data.wallet} on Elysium Mainnet (#${Number(data.blockNumber).toLocaleString("en-US")}). Official Harvest & Redeem actions are live.`
      : `Viewing public address ${data.wallet} (not your connected wallet). Connect this wallet to execute on-chain actions.`;

    $("xrayTotalUsd").textContent = fmtUsd(data.totalPortfolioUsd);
    $("xrayTotalHype").textContent = `${fmtNum(data.totalPortfolioHype, 4)} HYPE · ${data.positionCount} composite${data.positionCount === 1 ? "" : "s"}`;
    $("xrayOverlapPct").textContent = `${data.overlapSharePct.toFixed(1)}%`;
    $("xrayOverlapSub").textContent = data.overlapCount > 0 ? `${data.overlapCount} repeated token${data.overlapCount === 1 ? "" : "s"} across baskets` : "No multi-basket overlap";
    $("xrayRewardsUsd").textContent = fmtUsd(data.totalRewardsUsd);
    $("xrayNativeHype").textContent = `Wallet gas: ${fmtNum(data.nativeHype, 4)} HYPE`;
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
        ? "Direct Harvest & slippage-guarded Redeem on official contracts."
        : "Read-only on-chain snapshot · Connect your own wallet to Harvest or Redeem.";
    }

    const posCards = $("xrayPositionsCards");
    posCards.innerHTML = data.positions
      .map((p) => {
        let actionsHtml = "";
        if (isOwn) {
          const harvestBtn = p.canHarvest
            ? `<button type="button" class="btn-ghost-sm harvest-trigger" data-addr="${escHtml(p.address)}" data-sym="${escHtml(p.symbol)}">Harvest</button>`
            : `<button type="button" class="btn-ghost-sm" disabled title="No claimable launch rewards">No rewards</button>`;
          const redeemBtn = `<button type="button" class="btn-zap-pill redeem-trigger" data-addr="${escHtml(p.address)}" data-sym="${escHtml(p.symbol)}" data-wallet="${escHtml(data.wallet)}">Redeem</button>`;
          actionsHtml = `${harvestBtn}${redeemBtn}`;
        } else {
          const mUrl = p.montraUrl || `https://composites.montramarkets.xyz/c/${String(p.address || "").toLowerCase()}`;
          actionsHtml = `<span class="tag">Read-only</span><a href="${escHtml(mUrl)}" target="_blank" rel="noopener noreferrer" class="btn-ghost-sm">Montra ↗</a>`;
        }
        const badge = p.flags.includes("stranded_rewards")
          ? `<span class="tag tag-danger">Stranded</span>`
          : p.byMontra
            ? `<span class="tag tag-safe">Flagship</span>`
            : `<span class="tag">Community</span>`;

        return `
          <div class="alloc-card" data-sym="${escHtml(p.symbol)}">
            <div class="alloc-card-top">
              <div class="alloc-ident">
                <span class="token-dot ${dotClassFor(p.symbol)}"></span>
                <span class="alloc-sym">${escHtml(p.symbol)}</span>
                <span class="alloc-pct">${p.portfolioPct.toFixed(1)}%</span>
                ${badge}
              </div>
              <div class="alloc-actions">${actionsHtml}</div>
            </div>
            <div class="alloc-metrics-row">
              <span><strong>${fmtUsd(p.valueUsd)}</strong> · ${fmtNum(p.valueHype, 3)} HYPE</span>
              <span>${fmtNum(p.shares, 4)} sh</span>
            </div>
            <div class="alloc-route-note">
              <span>${escHtml(p.name)}</span>
              <span class="mono-sm">Rewards inside: ${p.rewardsUsd > 0 ? fmtUsd(p.rewardsUsd) : "—"}</span>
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
      posCards.querySelectorAll(".redeem-trigger").forEach((btn) => btn.addEventListener("click", () => openRedeemDrawer(btn.dataset.addr, btn.dataset.sym, btn.dataset.wallet)));
    }

    const leftBaskets = data.positions.map((p) => ({ symbol: p.symbol, weightPct: p.portfolioPct, subLabel: fmtUsd(p.valueUsd) }));
    renderLoomSVG($("xrayLoomStage"), leftBaskets, data.underlying, `Block #${Number(data.blockNumber).toLocaleString("en-US")}`, `HHI ${data.hhi.toFixed(0)} · ${data.overlapCount} overlapping`, "#xrayPositionsCards .alloc-card");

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
    state.walletData = null;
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

  async function loadFlowFeed() {
    try {
      const data = await apiGet("/api/flow?limit=60");
      state.flow = data;
      state.flowPage = 1;
      const badge = $("flowNoticeCount");
      if (badge) {
        const evCount = (data.counts && data.counts.total) || (data.events || []).length;
        badge.textContent = String(evCount);
        badge.classList.toggle("has-val", evCount > 0);
      }
      renderFlowView(data);
      requestAnimationFrame(syncAllThumbs);
    } catch (err) {
      toast(`Market flow error: ${err.message}`, "err");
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
        const acctBtn =
          e.accountFull && e.accountFull.startsWith("0x")
            ? `<button type="button" class="account-btn inspect-from-tape" data-addr="${escHtml(e.accountFull)}">${escHtml(e.account)}</button>`
            : `<span class="mono-sm muted">${escHtml(e.account || "—")}</span>`;
        const txLink = e.explorerTxUrl ? `<a href="${escHtml(e.explorerTxUrl)}" target="_blank" rel="noopener noreferrer" class="btn-ghost-sm">Tx ↗</a>` : "—";

        return `
          <tr>
            <td><span class="tag ${tagClass}">${escHtml(e.label)}</span></td>
            <td><strong>${escHtml(e.symbol)}</strong></td>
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
  async function connectWallet() {
    if (state.connectedWallet) {
      state.connectedWallet = null;
      state.connectedChainId = null;
      updateConnectButtons();
      toast("Wallet disconnected from Montra Loom.");
      if (state.inspectedAddress && state.walletData) renderWalletXray(state.walletData, false);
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
      if ($("walletAddressInput")) $("walletAddressInput").value = state.connectedWallet;
      await inspectWalletAddress(state.connectedWallet, true);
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
  // CENTERED DEFI CHECKOUT MODAL (Single Tx + Guided Multi-Step Queue)
  // =========================================================================
  function openDrawerShell(kicker, title, showQueue = false) {
    state.pendingTx = null;
    $("txDrawerKicker").textContent = kicker;
    $("txDrawerTitle").textContent = title;
    $("txDrawerStatus").textContent = "";
    $("txDrawerBody").innerHTML = `<div class="loading-skeleton">Verifying Montra Registry &amp; building live route…</div>`;
    $("confirmTxBtn").disabled = true;
    if ($("txQueueWrap")) $("txQueueWrap").classList.toggle("is-hidden", !showQueue);
    if ($("nextQueueBtn")) $("nextQueueBtn").classList.toggle("is-hidden", !showQueue);
    $("txDrawerBackdrop").classList.remove("is-hidden");
  }

  function closeTxDrawer() {
    $("txDrawerBackdrop").classList.add("is-hidden");
    state.pendingTx = null;
    state.txQueue = [];
    state.txQueueIdx = 0;
    state.txQueueDone = new Set();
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
            <span class="qstep-amt">${fmtNum(item.allocationHype, 1)} HYPE</span>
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
        state.txQueueIdx = Number(btn.dataset.qidx);
        loadCurrentQueueStep();
      });
    });
  }

  async function openBatchZapQueue() {
    if (!state.plan || !state.plan.allocations) return;
    const steps = state.plan.allocations.filter((a) => a.allocationHype > 0);
    if (!steps.length) return;
    state.txQueue = steps;
    state.txQueueIdx = 0;
    state.txQueueDone = new Set();
    await loadCurrentQueueStep();
  }

  async function loadCurrentQueueStep() {
    const step = state.txQueue[state.txQueueIdx];
    if (!step) return;
    openDrawerShell(`GUIDED ZAP · STEP ${state.txQueueIdx + 1} OF ${state.txQueue.length}`, `Zap into ${step.symbol}`, true);
    renderQueueStepper();
    await fetchAndRenderZapIn(step.address, step.symbol, step.allocationHype);
  }

  async function openSingleZapInDrawer(compositeAddr, symbol, hypeAmount) {
    state.txQueue = [];
    state.txQueueIdx = 0;
    state.txQueueDone = new Set();
    openDrawerShell("OFFICIAL MONTRA COMPOSITEZAPV3", `Zap into ${symbol}`, false);
    await fetchAndRenderZapIn(compositeAddr, symbol, hypeAmount);
  }

  async function fetchAndRenderZapIn(compositeAddr, symbol, hypeAmount) {
    try {
      const recipient = state.connectedWallet || "0x0000000000000000000000000000000000000001";
      const tx = await apiPost("/api/tx/zap-in", {
        compositeAddress: compositeAddr,
        recipientAddress: recipient,
        hypeAmount,
        slippageBps: Math.max(150, state.slippageBps),
      });
      renderDrawerPayload(tx);
      if (!state.connectedWallet) {
        $("txDrawerStatus").textContent = "Preview mode · connect your Elysium wallet to sign with your own address.";
      }
    } catch (err) {
      $("txDrawerBody").innerHTML = `<div class="notice-card sev-high"><div class="notice-title">Could not build Zap transaction</div><div class="notice-detail">${escHtml(err.message)}</div></div>`;
    }
  }

  function compactRouteLabel(routeStr) {
    const s = String(routeStr || "");
    if (/wrap/i.test(s)) return "Direct wrap";
    const m = s.match(/(\d+)-hop/i);
    if (m) return `${m[1]}-hop v4`;
    return s;
  }

  function renderDrawerPayload(tx, extraControlsHtml = "") {
    state.pendingTx = tx;
    const isConnected = Boolean(state.connectedWallet);
    const hypeUsd = (state.overview && state.overview.hypeUsd) || (state.plan && state.plan.hypeUsd) || 0;
    const calldataBytes = Math.max(0, (String(tx.data || "").length - 2) / 2);

    // 1. Visual Swap / Action Receipt Card (You Pay -> You Receive)
    let flowCardHtml = "";
    if (tx.action === "zapIn") {
      const estUsd = hypeUsd > 0 ? fmtUsd(Number(tx.estCostHype || 0) * hypeUsd) : "";
      const sym = tx.symbol || "COMPOSITE";
      flowCardHtml = `
        <div class="tx-flow-card">
          <div class="tx-flow-slot">
            <div class="tx-slot-head">
              <span class="mini-label">You pay (estimated)</span>
              <span class="mono-sm muted">${escHtml(estUsd)}</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num">${fmtNum(tx.estCostHype, 3)}</span>
              <span class="token-pill"><span class="token-dot dot-hype"></span>HYPE</span>
            </div>
            <div class="tx-slot-foot">
              <span>Max cap <strong>${fmtNum(tx.valueHype, 3)} HYPE</strong> (${(Number(tx.slippageBps || 150) / 100).toFixed(1)}% buffer)</span>
              <span class="loom-text">Unspent auto-refunds</span>
            </div>
          </div>

          <div class="tx-flow-bridge" aria-hidden="true">
            <span class="tx-arrow-orb">↓</span>
          </div>

          <div class="tx-flow-slot is-receive">
            <div class="tx-slot-head">
              <span class="mini-label">You receive</span>
              <span class="mono-sm muted">Mint via CompositeZapV3</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num loom-text">≈ ${fmtNum(tx.shares, 4)}</span>
              <span class="token-pill"><span class="token-dot ${dotClassFor(sym)}"></span>${escHtml(sym)}</span>
            </div>
          </div>
        </div>`;
    } else if (tx.action === "redeem") {
      const outputs = tx.expectedOutputs || [];
      const totalUsd = outputs.reduce((s, o) => s + Number(o.usd || 0), 0);
      const sym = (tx.contractLabel || "").match(/\(([^)]+)\)/)?.[1] || "SHARES";
      flowCardHtml = `
        <div class="tx-flow-card">
          <div class="tx-flow-slot">
            <div class="tx-slot-head">
              <span class="mini-label">You redeem</span>
              <span class="mono-sm muted">In-kind exit</span>
            </div>
            <div class="tx-slot-main">
              <span class="tx-big-num">${fmtNum(tx.shares, 4)}</span>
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
        </div>`;
    }

    // 2. Compact Visual Basket Route / Expected Outputs Card
    let legsCardHtml = "";
    if (tx.legs && tx.legs.length) {
      legsCardHtml = `
        <div class="tx-route-card">
          <div class="tx-route-head">
            <span class="mini-label">Basket route</span>
            <span class="mono-sm muted">${tx.legs.length} underlying legs</span>
          </div>
          <div class="tx-leg-list">
            ${tx.legs
              .map(
                (leg) => `
                <div class="tx-leg-row">
                  <div class="tx-leg-main">
                    <div class="tx-leg-left">
                      <span class="tx-leg-sym">${escHtml(leg.symbol)}</span>
                      <span class="tx-leg-pct">${Number(leg.weightPct).toFixed(1)}%</span>
                      <span class="tx-leg-pill">${escHtml(compactRouteLabel(leg.route))}</span>
                    </div>
                    <span class="tx-leg-cap">max ${fmtNum(leg.maxHype, 3)} HYPE</span>
                  </div>
                  <div class="tx-leg-bar"><span style="width:${Math.min(100, Number(leg.weightPct || 0))}%"></span></div>
                </div>`
              )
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

    // 3. Slim contextual alerts only (skip redundant refund string since it's already in the Pay card)
    const contextualWarnings = (tx.warnings || []).filter((w) => !/^Unspent HYPE above actual leg/i.test(w));
    const warnHtml = contextualWarnings
      .map((w) => `<div class="tx-inline-note"><span class="tx-note-dot"></span><span>${escHtml(w)}</span></div>`)
      .join("");

    // 4. Collapsible Single-Row Registry & ABI Verification Bar
    const shortContract = (tx.contractLabel || "Official Contract").replace(/^Official Montra\s+/i, "");
    const explorerAddrUrl = `https://elysium.kinetiq.xyz/explorer/address/${encodeURIComponent(tx.to)}`;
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
          <div class="tx-meta-row">
            <span class="tx-meta-k">Registry Proof</span>
            <span class="tx-meta-v">${shortAddr(tx.registryProof)} · Elysium (99901)</span>
          </div>
          <div class="tx-meta-row">
            <span class="tx-meta-k">ABI Calldata</span>
            <span class="tx-meta-v">
              <span>${calldataBytes} bytes</span>
              <button type="button" class="tx-mini-btn copy-data-btn">Copy hex</button>
            </span>
          </div>
          <pre class="tx-calldata-pre">${escHtml(tx.data)}</pre>
        </div>
      </details>`;

    $("txDrawerBody").innerHTML = `
      ${extraControlsHtml}
      ${flowCardHtml}
      ${legsCardHtml}
      ${warnHtml}
      ${verifyHtml}
    `;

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
    if (copyDataBtn) {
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
    confirmBtn.disabled = false;
    const stepSuffix = state.txQueue.length > 1 ? ` (${state.txQueueIdx + 1}/${state.txQueue.length})` : "";
    const verb = tx.action === "zapIn" ? `Zap ${tx.symbol || ""}` : tx.action === "redeem" ? "Redeem" : "Harvest";
    confirmBtn.textContent = isConnected ? `Confirm & ${verb}${stepSuffix}` : `Connect wallet to ${verb.split(" ")[0]}${stepSuffix}`;
  }

  async function openHarvestDrawer(compositeAddr, symbol) {
    state.txQueue = [];
    openDrawerShell("OFFICIAL MONTRA COMPOSITE", `Harvest Rewards · ${symbol}`, false);
    try {
      const tx = await apiPost("/api/tx/harvest", { compositeAddress: compositeAddr });
      renderDrawerPayload(tx);
    } catch (err) {
      $("txDrawerBody").innerHTML = `<div class="notice-card sev-high"><div class="notice-title">Harvest unavailable</div><div class="notice-detail">${escHtml(err.message)}</div></div>`;
    }
  }

  async function openRedeemDrawer(compositeAddr, symbol, walletAddr, sharesPct = 100) {
    state.txQueue = [];
    openDrawerShell("OFFICIAL MONTRA COMPOSITE", `Redeem In-Kind · ${symbol}`, false);
    try {
      const tx = await apiPost("/api/tx/redeem", {
        compositeAddress: compositeAddr,
        walletAddress: walletAddr,
        sharesPct,
        slippageBps: 100,
      });
      const pctBar = `
        <div class="recessed-tray redeem-pct-tray" id="redeemPctPills">
          ${[25, 50, 100]
            .map((p) => `<button type="button" class="tray-btn ${p === sharesPct ? "is-active" : ""}" data-rpct="${p}">${p}% shares</button>`)
            .join("")}
        </div>`;
      renderDrawerPayload(tx, pctBar);
      document.querySelectorAll("#redeemPctPills button").forEach((b) => {
        b.addEventListener("click", () => openRedeemDrawer(compositeAddr, symbol, walletAddr, Number(b.dataset.rpct)));
      });
    } catch (err) {
      $("txDrawerBody").innerHTML = `<div class="notice-card sev-high"><div class="notice-title">Redeem preview unavailable</div><div class="notice-detail">${escHtml(err.message)}</div></div>`;
    }
  }

  async function executePendingTx() {
    if (!state.pendingTx) return;
    if (!state.connectedWallet) {
      await connectWallet();
      if (!state.connectedWallet) return;
      if (state.pendingTx.action === "zapIn") {
        if (state.txQueue.length) await loadCurrentQueueStep();
        else await openSingleZapInDrawer(state.pendingTx.composite, state.pendingTx.symbol, state.pendingTx.estCostHype);
        return;
      }
    }

    const eth = window.ethereum;
    if (!eth) {
      toast("No injected wallet found.", "err");
      return;
    }

    const btn = $("confirmTxBtn");
    btn.disabled = true;
    $("txDrawerStatus").textContent = "Checking Elysium Mainnet (99901)…";

    try {
      await ensureElysiumNetwork(eth);
      $("txDrawerStatus").textContent = "Awaiting wallet signature…";
      const txHash = await eth.request({
        method: "eth_sendTransaction",
        params: [{ from: state.connectedWallet, to: state.pendingTx.to, data: state.pendingTx.data, value: state.pendingTx.value || "0x0" }],
      });
      $("txDrawerStatus").innerHTML = `Submitted! <a href="https://elysium.kinetiq.xyz/explorer/tx/${escHtml(txHash)}" target="_blank" rel="noopener noreferrer" style="text-decoration:underline;color:#45e3b0;">View on Elysium Explorer ↗</a>`;
      toast(`Transaction sent: ${shortAddr(txHash)}`, "ok");

      if (state.txQueue.length > 0) {
        state.txQueueDone.add(state.txQueueIdx);
        renderQueueStepper();
        const nextIdx = state.txQueue.findIndex((_, i) => !state.txQueueDone.has(i));
        if (nextIdx !== -1) {
          setTimeout(() => {
            state.txQueueIdx = nextIdx;
            loadCurrentQueueStep();
          }, 900);
        }
      }
    } catch (err) {
      $("txDrawerStatus").textContent = err.message || "Transaction rejected.";
      toast(err.message || "Transaction canceled.", "err");
    } finally {
      btn.disabled = false;
    }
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

    $("connectWalletBtn").addEventListener("click", connectWallet);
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
      const val = parseFloat(e.target.value);
      if (!Number.isFinite(val) || val < 0.1) return;
      state.budgetHype = val;
      document.querySelectorAll("#budgetTray [data-budget]").forEach((p) => {
        p.classList.toggle("is-active", Number(p.dataset.budget) === val);
      });
      syncSliderThumb($("budgetTray"), ".tray-thumb", ".tray-btn.is-active");
      const local = computePlanLocally();
      if (local) {
        state.plan = local;
        renderMixPlan(local);
      }
      clearTimeout(budgetTimer);
      budgetTimer = setTimeout(loadMixPlan, 220);
    });

    document.querySelectorAll("#budgetTray [data-budget]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = Number(btn.dataset.budget);
        state.budgetHype = val;
        $("budgetInput").value = String(val);
        document.querySelectorAll("#budgetTray [data-budget]").forEach((p) => p.classList.toggle("is-active", p === btn));
        syncSliderThumb($("budgetTray"), ".tray-thumb", ".tray-btn.is-active");
        loadMixPlan();
      });
    });

    document.querySelectorAll("#modeTray [data-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.mode = btn.dataset.mode;
        document.querySelectorAll("#modeTray [data-mode]").forEach((b) => b.classList.toggle("is-active", b === btn));
        syncSliderThumb($("modeTray"), ".tray-thumb", ".tray-btn.is-active");
        loadMixPlan();
      });
    });

    document.querySelectorAll("#slipTray .slip-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.slippageBps = Number(btn.dataset.slip);
        document.querySelectorAll("#slipTray .slip-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
        syncSliderThumb($("slipTray"), ".tray-thumb", ".tray-btn.is-active");
        loadMixPlan();
      });
    });

    $("includeExistingToggle").addEventListener("change", (e) => {
      state.includeExistingInPlan = e.target.checked;
      loadMixPlan();
    });

    $("zapAllBtn").addEventListener("click", () => {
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
      state.includeExistingInPlan = true;
      $("includeExistingToggle").checked = true;
      switchTab("mix");
      loadMixPlan();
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
        if (!state.txQueue.length) return;
        state.txQueueIdx = (state.txQueueIdx + 1) % state.txQueue.length;
        loadCurrentQueueStep();
      });
    }
    $("confirmTxBtn").addEventListener("click", executePendingTx);
    $("txDrawerBackdrop").addEventListener("click", (e) => {
      if (e.target === $("txDrawerBackdrop")) closeTxDrawer();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("txDrawerBackdrop").classList.contains("is-hidden")) closeTxDrawer();
    });

    window.addEventListener("resize", () => requestAnimationFrame(syncAllThumbs));

    if (window.ethereum && window.ethereum.on) {
      window.ethereum.on("accountsChanged", (accs) => {
        state.connectedWallet = accs && accs.length ? accs[0] : null;
        updateConnectButtons();
        if (state.connectedWallet) {
          $("walletAddressInput").value = state.connectedWallet;
          inspectWalletAddress(state.connectedWallet, true);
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
  }

  document.addEventListener("DOMContentLoaded", init);
})();
