const openPanelOnClick = () => chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.runtime.onInstalled.addListener(openPanelOnClick);
chrome.runtime.onStartup.addListener(openPanelOnClick);

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== "solve-fill" || !tab) return;
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {}); // must run first, while the key press still counts
  chrome.storage.session.set({ pendingSolve: Date.now() });
  chrome.runtime.sendMessage({ type: "solveFill" }).catch(() => {}); // no listener yet if the panel is still opening
});
