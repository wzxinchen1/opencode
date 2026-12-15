const base = (process.env.OPENCODE_PM_BASE ?? 'https://code.ezword.online').replace(/\/+$/, '')
const response = await fetch(`${base}/api/machines`)
if (!response.ok) throw new Error(`GET ${base}/api/machines 返回 HTTP ${response.status}`)
const data = await response.json()
if (!Array.isArray(data.machines)) throw new Error(`GET ${base}/api/machines 返回缺少 machines 数组`)
const targets = []
for (const machine of data.machines) {
  const profile = machine.opencodeDeploy
  if (profile === null || profile === undefined) continue
  targets.push(
    [
      machine.id,
      profile.transport,
      profile.address ?? '',
      profile.distro ?? '',
      profile.user,
      profile.unit,
      profile.bin,
    ].join('|'),
  )
}
if (targets.length === 0) throw new Error('PM 机器表没有任何 opencodeDeploy 档案')
for (const target of targets) console.log(target)
