#!/bin/bash
# Runs inside a TAK node task: every 15 s, one line per JVM (messaging, api) in /tmp/sample.tsv:
# epoch, role, pid, cpu_ticks, threads, open_fds, rss_kb, heap_used_mb, heap_cap_mb, old_used_mb, ygc, ygct, fgc, fgct, established_8089
while true; do
  ts=$(date +%s)
  est=$(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk '$2 ~ /:1F91$/ && $4=="01"' | wc -l)
  for role in messaging api; do
    pid=$(pgrep -f "spring.profiles.active=$role" | head -1)
    [ -z "$pid" ] && continue
    st=$(awk '{print $14+$15 "\t" $20}' /proc/$pid/stat)
    fds=$(ls /proc/$pid/fd 2>/dev/null | wc -l)
    rss=$(awk '/VmRSS/{print $2}' /proc/$pid/status)
    gc=$(jstat -gc $pid 2>/dev/null | tail -1 | awk '{printf "%.0f\t%.0f\t%.0f\t%s\t%s\t%s\t%s", $3+$4+$6+$8, $1+$2+$5+$7, $8, $13, $14, $15, $16}')
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$ts" "$role" "$pid" "$st" "$fds" "$rss" "$gc" "$est" >> /tmp/sample.tsv
  done
  sleep 15
done
