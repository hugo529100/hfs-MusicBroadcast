<img width="1080" height="2400" alt="Screenshot_2026-09-06-14-41-57-419_com android chrome" src="https://github.com/user-attachments/assets/d9fbb73a-6897-4e5b-b9c0-9be36a983a9d" />

 
 
 Important: WebSocket Server This plugin requires a WebSocket server running on port 8123 to enable real-time communication.

Option 1: Using the Provided Binary (Recommended) Run ws_server_pure15.exe in the background on your HFS server. This lightweight server handles all WebSocket signaling.

Option 2: Regenerate the Server (For Maximum Security) If you don't trust the pre-compiled EXE, you can regenerate it yourself:

Locate ws_server_pure.py and pure.bat in the plugin directory

Run the batch file or manually execute:

text py - pure.bat or

text python ws_server_pure.py This will generate a fresh ws_server_pure15.exe from the source code

Security Note: The WebSocket server runs locally on your HFS server and only accepts connections from localhost. All voice data is transmitted through HFS's existing HTTP infrastructure.
