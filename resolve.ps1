$ErrorActionPreference = 'Continue'
Set-Location "$env:TEMP\sf-merge"
$repo = 'svg153/canvas-software-factory'
$map = @{357=342; 368=359; 377=371; 379=372; 380=375}

function Resolve-Readme($path) {
  $lines = Get-Content $path
  $out = New-Object System.Collections.ArrayList
  $state = 'normal'
  $head = New-Object System.Collections.ArrayList
  $main = New-Object System.Collections.ArrayList
  foreach ($ln in $lines) {
    if ($ln -match '^<<<<<<< ') { $state = 'head'; continue }
    if ($ln -match '^=======\s*$' -and $state -eq 'head') { $state = 'main'; continue }
    if ($ln -match '^>>>>>>> ' -and $state -eq 'main') {
      # HEAD block + main lines excluding duplicate docs/adr/ line
      foreach ($h in $head) { [void]$out.Add($h) }
      foreach ($m in $main) { if ($m -notmatch 'docs/adr/') { [void]$out.Add($m) } }
      $head.Clear(); $main.Clear(); $state = 'normal'; continue
    }
    if ($state -eq 'head') { [void]$head.Add($ln); continue }
    if ($state -eq 'main') { [void]$main.Add($ln); continue }
    [void]$out.Add($ln)
  }
  Set-Content -Path $path -Value $out -Encoding utf8
  git add -- $path 2>&1 | Out-Null
}

$pending = @($map.Keys)
for ($pass = 1; $pass -le 6; $pass++) {
  Write-Host ("--- pass {0} ({1} pendientes) ---" -f $pass, $pending.Count)
  git fetch origin main "+refs/heads/task/*:refs/remotes/origin/task/*" 2>&1 | Out-Null
  $still = @()
  foreach ($pr in ($pending | Sort-Object)) {
    $branch = "task/issue-$($map[$pr])"
    git checkout -B work "origin/$branch" 2>&1 | Out-Null
    git merge origin/main --no-edit 2>&1 | Out-Null
    $un = git diff --name-only --diff-filter=U
    if (-not $un) {
      # already clean (nothing to resolve); just push+merge
    } else {
      foreach ($f in $un) {
        if ($f -match 'README\.md$') { Resolve-Readme $f }
        else { git checkout --ours -- $f 2>&1 | Out-Null; git add -- $f 2>&1 | Out-Null }
      }
      git add -A 2>&1 | Out-Null
      git commit --no-edit 2>&1 | Out-Null
    }
    git push origin ("work:" + $branch) 2>&1 | Out-Null
    $ok = $false
    for ($t = 1; $t -le 4 -and -not $ok; $t++) {
      $out = gh pr merge $pr --repo $repo --squash --admin 2>&1 | Out-String
      if ($LASTEXITCODE -eq 0) { $ok = $true }
      else { Start-Sleep -Seconds 12 }
    }
    if ($ok) { Write-Host ("PR {0}: MERGED" -f $pr) }
    else { Write-Host ("PR {0}: fail ({1})" -f $pr, (($out.Trim() -split "`n")[0])); $still += $pr }
  }
  if ($still.Count -eq 0) { Write-Host 'TODOS RESUELTOS Y MERGEADOS'; break }
  $pending = $still
}