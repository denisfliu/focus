import { contextBridge, ipcRenderer } from "electron";
import type { ChatEvent, FocusApi, Rect, TabCommand, UiFocus, UiState } from "./shared";

const api: FocusApi = {
  send: (text: string) => ipcRenderer.send("chat:send", text),
  stop: () => ipcRenderer.send("chat:stop"),
  typing: () => ipcRenderer.send("chat:typing"),
  tab: (cmd: TabCommand) => ipcRenderer.send("tab", cmd),
  layout: (rects: Record<string, Rect>) => ipcRenderer.send("layout", rects),
  ready: () => ipcRenderer.send("ready"),
  onState: (fn: (s: UiState) => void) => void ipcRenderer.on("state", (_e, s: UiState) => fn(s)),
  onChat: (fn: (e: ChatEvent) => void) => void ipcRenderer.on("chat", (_e, ev: ChatEvent) => fn(ev)),
  onFocus: (fn: (where: UiFocus) => void) => void ipcRenderer.on("focus", (_e, where: UiFocus) => fn(where)),
};

contextBridge.exposeInMainWorld("focusApp", api);
