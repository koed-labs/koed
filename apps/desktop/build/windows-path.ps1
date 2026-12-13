function Invoke-KoedPath([string] $op, [string] $dir) {
  $root = Read-InstallLocation
  if (!$dir -or $dir -match '[;%"\r\n]' -or !$root -or (Join-Path $root 'resources\windows-native\bin') -ine $dir) {
    throw 'Install Koed Desktop for this Windows user before setting up the command line.'
  }
  $before = Read-UserPath
  $owned = Read-ManagedDirectory
  if ($owned -and $owned -cne $dir) { throw 'Koed has a different recorded PATH entry. Review your Windows user PATH.' }
  $raw = $before.Value
  $entries = if ($null -ne $raw) { $raw.Split(';') }
  $matchesFound = 0
  $configured = $false
  $external = $false
  foreach ($entry in @((Read-MachinePath).Split(';')) + @($entries)) {
    if (!$entry) { continue }
    $expanded = [Environment]::ExpandEnvironmentVariables($entry.Trim().Trim('"')).TrimEnd('\').Replace('/','\')
    if ($expanded -ieq $dir) {
      $configured = $true
      $matchesFound++
      if ($entry -cne $dir) { $external = $true }
    } elseif (!$configured -and $op -ne 'remove' -and $expanded -match '^[A-Za-z]:\\') {
      foreach ($ext in @('.exe','.com','.cmd','.bat','.ps1','')) {
        if ([IO.File]::Exists([IO.Path]::Combine($expanded, 'koed' + $ext))) {
          throw 'Another koed command takes precedence. Review your Windows PATH before trying again.'
        }
      }
    }
  }
  if ($owned -and ($matchesFound -gt 1 -or $external -or ($configured -and !(@($entries) -ccontains $dir)))) {
    throw 'The Koed PATH entry was changed or duplicated. Review your Windows user PATH.'
  }
  if ($op -eq 'add' -and !$configured) {
    $next = if ($raw) { $raw + ';' + $dir } else { $dir }
    if ($next.Length -ge 32767) { throw 'The Windows user PATH is too long.' }
    Write-UserPath $before $next
    try { Write-ManagedDirectory $dir }
    catch {
      # Restore only if the value we just wrote is still current.
      Write-UserPath @{Value=$next;Kind=$before.Kind} $raw
      throw 'Could not record ownership of the Koed PATH entry. The change was rolled back.'
    }
    $configured = $true
    $owned = $dir
    Notify-EnvironmentChange
  } elseif ($op -eq 'remove' -and $owned) {
    if ($configured) {
      $remaining = @($entries | Where-Object { $_ -cne $dir })
      $next = if ($remaining.Count) { $remaining -join ';' } else { $null }
      Write-UserPath $before $next
      $configured = $false
    }
    Write-ManagedDirectory $null
    if ($matchesFound) { Notify-EnvironmentChange }
    $owned = $null
  }
  @{configured=$configured;managed=[bool]($owned -and $configured)} | ConvertTo-Json -Compress
}
