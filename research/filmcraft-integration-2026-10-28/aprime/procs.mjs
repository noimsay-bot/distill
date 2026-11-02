// 프로세스별 자원 스냅샷(Windows Win32_Process; WorkingSetSize는 바이트, PeakWorkingSetSize는 KB): 지정 PID와 그 직계 자식(ffmpeg 등)을 따로 적는다. 공유 Node 프로세스 수치와 섞지 않기 위함.
import { execFileSync } from 'node:child_process';

export function procs(pids) {
  const ps = `Get-CimInstance Win32_Process | Where-Object { ${pids.map((p) => `$_.ProcessId -eq ${p} -or $_.ParentProcessId -eq ${p}`).join(' -or ')} } | Select-Object ProcessId,ParentProcessId,Name,WorkingSetSize,PeakWorkingSetSize,UserModeTime,KernelModeTime | ConvertTo-Json -Compress`;
  try {
    let v = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true }) || '[]');
    if (!Array.isArray(v)) v = [v];
    return v.map((x) => ({ pid: x.ProcessId, ppid: x.ParentProcessId, name: x.Name, ws_mb: +(x.WorkingSetSize / 1048576).toFixed(1), peak_ws_mb: +(x.PeakWorkingSetSize / 1024).toFixed(1), cpu_s: +((Number(x.UserModeTime) + Number(x.KernelModeTime)) / 1e7).toFixed(2) }));
  } catch (e) { return [{ error: String(e).slice(0, 200) }]; }
}
