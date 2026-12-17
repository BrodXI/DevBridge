[Setup]
AppId={{F54037CE-3528-4A8E-83E8-D9936C417B5A}
AppName=DevBridge
AppVersion=0.2.0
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
Name: "{group}\DevBridge"; Filename: "{app}\DevBridge.exe"; WorkingDir: "{app}"
Name: "{group}\Legacy terminal wizard"; Filename: "{app}\node.exe"; Parameters: """{app}\src\windows-wizard.mjs"""; WorkingDir: "{app}"
Name: "{group}\Native Integration Guide"; Filename: "{app}\docs\NATIVE_INTEGRATION.md"
Name: "{autodesktop}\DevBridge"; Filename: "{app}\DevBridge.exe"; WorkingDir: "{app}"; Tasks: desktopicon
[Tasks]
Name: desktopicon; Description: "Create a desktop shortcut"; Flags: unchecked
[Run]
Filename: "{app}\DevBridge.exe"; WorkingDir: "{app}"; Description: "Open DevBridge desktop dashboard"; Flags: nowait postinstall skipifsilent
