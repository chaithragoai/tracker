# Required manual step for live PACA auto-activation

Server fixes are deployed. To complete the live path:

1. Open Chrome → `chrome://extensions` → enable **Developer mode**
2. **Load unpacked** → select `/Users/chaithra/Desktop/tracker/extension`
3. Open https://paca.goai.solutions and ensure you are logged in
4. Open the extension popup → **Sync local device credentials** → **Sync Paca cards now**
5. Confirm popup shows `Paca: synced · N card(s)` with N > 0
6. Change a To Do card to In Progress in Paca/PR Pilot
7. Within ~5 minutes (or after another Sync), the tracker should show the card and auto-select it when it is the single newly In Progress card

Dashboard: http://127.0.0.1:8787 — sync label must show a **fresh** Chrome session time, not a stale warning.