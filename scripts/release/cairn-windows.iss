#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef SourceDir
  #define SourceDir "..\..\dist\nsh-release\pkg\Cairn"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\dist\nsh-release"
#endif
#ifndef OutputBaseFilename
  #define OutputBaseFilename "Cairn-" + AppVersion + "-windows-x86_64-setup"
#endif

; #7934 C2: stage immutable generation directory plus tiny outer launcher before compiling setup.exe.
#ifndef VersionedStageDir
  #define VersionedStageDir AddBackslash(GetEnv("TEMP")) + "cairn-inno-versioned-layout"
#endif
#define PrepareLayoutScript AddBackslash(SourcePath) + "prepare-windows-versioned-layout.mjs"
#if Exec("node.exe", '"' + PrepareLayoutScript + '" --app-dir "' + SourceDir + '" --stage-dir "' + VersionedStageDir + '" --version "' + AppVersion + '"', "", 1) != 0
  #error Versioned Windows layout staging failed; see Node output above
#endif

[Setup]
AppId={{A7C1D4E2-8B3F-4E9A-9D2C-5F6B1E3A8C4D}
AppName=Cairn
AppVersion={#AppVersion}
AppPublisher=Cairn
AppPublisherURL=https://cairne.org
AppSupportURL=https://github.com/cairn-workspace/cairn/issues
AppUpdatesURL=https://github.com/cairn-workspace/cairn/releases
DefaultDirName={autopf}\Cairn
DefaultGroupName=Cairn
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
CloseApplicationsFilter=*.exe,*.dll,*.node
UninstallDisplayIcon={app}\Cairn.exe
UninstallDisplayName=Cairn
OutputDir={#OutputDir}
OutputBaseFilename={#OutputBaseFilename}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
ShowLanguageDialog=auto

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
#if FileExists(AddBackslash(CompilerPath) + "Languages\ChineseSimplified.isl")
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"
#elif FileExists(AddBackslash(CompilerPath) + "Languages\Unofficial\ChineseSimplified.isl")
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\Unofficial\ChineseSimplified.isl"
#endif

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#AddBackslash(VersionedStageDir)}*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\Cairn"; Filename: "{app}\Cairn.exe"
Name: "{autodesktop}\Cairn"; Filename: "{app}\Cairn.exe"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Classes\cairn"; ValueType: string; ValueName: ""; ValueData: "URL:Cairn Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\cairn"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\cairn\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\Cairn.exe,0"
Root: HKCU; Subkey: "Software\Classes\cairn\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Cairn.exe"" ""%1"""

[Run]
Filename: "{app}\Cairn.exe"; Description: "{cm:LaunchProgram,Cairn}"; Flags: nowait postinstall skipifsilent
