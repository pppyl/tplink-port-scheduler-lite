$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$root = Split-Path -Parent $PSScriptRoot
$nodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$version = & $nodePath -p "process.versions.node"
if ($LASTEXITCODE -ne 0 -or ([version]$version).Major -lt 20) {
    throw 'Node.js 20 or later is required'
}

$dist = Join-Path $root 'dist'
[void][IO.Directory]::CreateDirectory($dist)
$license = Join-Path (Split-Path -Parent $nodePath) 'LICENSE'
if (!(Test-Path -LiteralPath $license -PathType Leaf)) {
    $license = Join-Path $dist "node-v$version-LICENSE"
    if (!(Test-Path -LiteralPath $license -PathType Leaf)) {
        $uri = "https://raw.githubusercontent.com/nodejs/node/v$version/LICENSE"
        Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $license -TimeoutSec 30
    }
}
$archive = Join-Path $dist 'tplink-port-scheduler-windows-portable.zip'
$tempArchive = Join-Path $dist ([Guid]::NewGuid().ToString('N') + '.zip')

function Add-PortableFile([string]$Source, [string]$Entry) {
    [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
        $zip, $Source, $Entry, [IO.Compression.CompressionLevel]::Fastest
    )
}

# Only distribute application assets and the Node runtime, never a working directory.
$zip = [IO.Compression.ZipFile]::Open($tempArchive, [IO.Compression.ZipArchiveMode]::Create)
try {
    foreach ($name in @('package.json', 'README.md', 'start.bat')) {
        Add-PortableFile (Join-Path $root $name) $name
    }
    foreach ($folder in @('src', 'public')) {
        foreach ($file in Get-ChildItem -LiteralPath (Join-Path $root $folder) -Recurse -File) {
            if ($file.Extension -notin @('.js', '.css', '.html', '.png', '.svg', '.ico')) { continue }
            $entry = $file.FullName.Substring($root.Length + 1).Replace('\', '/')
            Add-PortableFile $file.FullName $entry
        }
    }
    Add-PortableFile $nodePath 'runtime/node.exe'
    Add-PortableFile $license 'runtime/LICENSE'
} finally {
    $zip.Dispose()
}
Move-Item -LiteralPath $tempArchive -Destination $archive -Force
Write-Output "Created $archive"
