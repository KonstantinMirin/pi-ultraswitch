#!/usr/bin/env node
/**
 * zswap CLI — cycle or select the active Z.AI (GLM) Coding Plan key for
 * ALL Pi sessions. Thin companion to the Pi extension: every store
 * primitive comes from store.ts, so the atomic swap, the key-set
 * semantics, the label guard, and the hysteresis clock are one
 * implementation shared by both tools.
 *
 * usage:
 *   zswap               cycle to the next available (non-benched) key
 *   zswap <label>       switch to ~/.pi/zai-keys/keys/<label>
 *   zswap status        list keys and show the active one
 */

import * as store from "./store.ts";

const root = store.defaultRoot();
const LABEL_RE = /^[a-zA-Z0-9._-]+$/;

function status(): void {
  const state = store.readState(root);
  const now = Date.now();
  const active = store.readCurrent(root);
  console.log(`active: ${active ?? "(none)"}`);
  const labels = store.readKeyLabels(root);
  for (const label of labels) {
    const dead = state.keys?.[label]?.deadUntil;
    const benched = dead !== undefined && dead > now ? " · benched" : "";
    console.log(`  ${label}${label === active ? "  <- active" : ""}${benched}`);
  }
  if (labels.length === 0) {
    console.log("  (no keys — add one with /uswitch add, or write ~/.pi/zai-keys/keys/<label>)");
  }
}

function select(label: string): void {
  if (!store.readKey(label, root)) {
    console.error(`no key file '${label}' in ${root}/keys/`);
    status();
    process.exitCode = 1;
    return;
  }
  store.setCurrent(label, root);
  const state = store.readState(root);
  state.lastSwitchAt = Date.now(); // keep the hysteresis clock honest across CLI switches
  store.writeState(state, root);
  console.log(`zai key -> ${label} (all Pi sessions switch on their next request)`);
}

function cycle(): void {
  const state = store.readState(root);
  const now = Date.now();
  const labels = store.readKeyLabels(root).filter((label) => {
    const dead = state.keys?.[label]?.deadUntil;
    return dead === undefined || dead <= now;
  });
  if (labels.length === 0) {
    console.error(`no key files in ${root}/keys/`);
    process.exitCode = 1;
    return;
  }
  if (labels.length === 1) {
    console.error(`only one key (${labels[0]}); add more key files to cycle`);
    return;
  }
  const cur = store.readCurrent(root);
  const idx = labels.indexOf(cur ?? "");
  select(labels[(idx + 1) % labels.length]);
}

const arg = process.argv[2] ?? "next";
switch (arg) {
  case "status":
    status();
    break;
  case "next":
    cycle();
    break;
  default:
    if (!LABEL_RE.test(arg)) {
      console.error("invalid label (letters, digits, dot, dash, underscore)");
      process.exitCode = 2;
      break;
    }
    select(arg);
}
