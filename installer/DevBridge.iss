[Setup]
AppId={{F54037CE-3528-4A8E-83E8-D9936C417B5A}
AppName=DevBridge Pilot
AppVersion=0.1.3
AppPublisher=DevBridge
DefaultDirName={localappdata}\Programs\DevBridge
DefaultGroupName=DevBridge
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
OutputDir=..\dist
OutputBaseFilename=DevBridge-Setup-x64
Compression=lzma2
SolidCompression=yes
UninstallDisplayName=DevBridge Pilot
CloseApplications=no
RestartApplications=no
[Files]
Source: "..\installer-stage\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
[Icons]
Name: "{group}\DevBridge Setup"; Filename: "{app}\node.exe"; Parameters: """{app}\src\windows-wizard.mjs"""; WorkingDir: "{app}"
Name: "{group}\Native Integration Guide"; Filename: "{app}\docs\NATIVE_INTEGRATION.md"
Name: "{autodesktop}\DevBridge"; Filename: "{app}\node.exe"; Parameters: """{app}\src\windows-wizard.mjs"""; WorkingDir: "{app}"; Tasks: desktopicon
[Tasks]
Name: desktopicon; Description: "Create a desktop shortcut"; Flags: unchecked
[Run]
Filename: "{app}\node.exe"; Parameters: """{app}\src\windows-wizard.mjs"""; WorkingDir: "{app}"; Description: "Open DevBridge Host / Join setup"; Flags: nowait postinstall skipifsilent
