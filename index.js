import 'dotenv/config';
import { readFileSync } from 'node:fs';
import express from 'express';
import { Client, GatewayIntentBits } from 'discord.js';
import { createClient } from '@supabase/supabase-js';

const cfg = JSON.parse(readFileSync(new URL('./config.json', import.meta.url), 'utf8'));
const { DISCORD_TOKEN, GUILD_ID, SUPABASE_URL, SUPABASE_SERVICE_KEY, API_SECRET, PORT } = process.env;

const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });

let verifiedRoleId = null;
let rankRoleMap = {}; // { "50": roleId, ... } 로블록스 랭크 → 디스코드 역할
const managedRankRoles = () => Object.values(rankRoleMap);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 역할이 없으면 만들고, 있으면 이름으로 찾아서 재사용 (재시작해도 중복 생성 안 됨)
async function ensureRoles(guild) {
  const roles = await guild.roles.fetch();
  const ensure = async (name, opts = {}) =>
    roles.find((r) => r.name === name) ??
    (await guild.roles.create({ name, reason: '한성홀딩스 봇 자동 생성', ...opts }));

  verifiedRoleId = (await ensure(cfg.verifiedRoleName, { color: cfg.verifiedRoleColor })).id;

  if (!cfg.robloxGroupId) return;
  try {
    const res = await fetch(`https://groups.roblox.com/v1/groups/${cfg.robloxGroupId}/roles`);
    if (!res.ok) throw new Error(`roblox ${res.status}`);
    const { roles: groupRoles } = await res.json();
    const map = {};
    for (const gr of groupRoles) {
      if (gr.rank === 0) continue; // 그룹 미가입(Guest)은 제외
      const role = await ensure(`${cfg.rolePrefix}${gr.name}`, { hoist: true });
      map[String(gr.rank)] = role.id;
    }
    rankRoleMap = map;
    console.log(`랭크 역할 준비 완료: ${Object.keys(map).length}개`);
  } catch (e) {
    console.error('랭크 역할 생성 실패 (기존 설정 유지):', e.message);
  }
}

async function getRobloxRank(robloxId) {
  if (!cfg.robloxGroupId) return null;
  try {
    const res = await fetch(`https://groups.roblox.com/v2/users/${robloxId}/groups/roles`);
    if (!res.ok) return null;
    const { data } = await res.json();
    const g = data.find((x) => x.group.id === cfg.robloxGroupId);
    return g ? g.role.rank : 0; // 0 = 그룹 미가입
  } catch {
    return null; // 조회 실패 시 역할을 건드리지 않음
  }
}

async function getLink(discordId) {
  const { data } = await db.from('links').select('*').eq('discord_id', discordId).maybeSingle();
  return data;
}

async function removeAll(member) {
  const ids = [verifiedRoleId, ...managedRankRoles()].filter((id) => member.roles.cache.has(id));
  if (ids.length) await member.roles.remove(ids, '연동 해제');
}

async function applyMember(discordId) {
  const guild = await client.guilds.fetch(GUILD_ID);
  const member = await guild.members.fetch(discordId).catch(() => null);
  if (!member) return { ok: false, reason: 'not_in_server' };

  const link = await getLink(discordId);
  if (!link) {
    await removeAll(member).catch(console.error);
    return { ok: true, linked: false };
  }

  const wanted = new Set([verifiedRoleId]);
  const rank = await getRobloxRank(link.roblox_id);
  if (rank !== null && rankRoleMap[String(rank)]) wanted.add(rankRoleMap[String(rank)]);

  // 랭크 조회가 실패(null)하면 랭크 역할은 그대로 둔다
  const toRemove = managedRankRoles().filter((id) => rank !== null && !wanted.has(id) && member.roles.cache.has(id));
  const toAdd = [...wanted].filter((id) => !member.roles.cache.has(id));
  if (toRemove.length) await member.roles.remove(toRemove, '로블록스 랭크 동기화').catch(console.error);
  if (toAdd.length) await member.roles.add(toAdd, '계정 연동').catch(console.error);

  const nick = cfg.nicknameFormat.replace('{robloxName}', link.roblox_name).slice(0, 32);
  if (member.id !== guild.ownerId && member.manageable && member.nickname !== nick) {
    await member.setNickname(nick, '로블록스 닉네임 동기화').catch(console.error);
  }
  return { ok: true, linked: true, rank };
}

async function syncAll() {
  const guild = await client.guilds.fetch(GUILD_ID);
  await ensureRoles(guild).catch(console.error);
  const { data } = await db.from('links').select('discord_id');
  for (const row of data ?? []) {
    await applyMember(row.discord_id).catch(console.error);
    await sleep(1500); // 레이트리밋 보호
  }
  console.log(`전체 동기화 완료: ${data?.length ?? 0}명`);
}

client.on('guildMemberAdd', (m) => applyMember(m.id).catch(console.error));

client.once('ready', () => {
  console.log(`로그인: ${client.user.tag}`);
  syncAll();
  setInterval(syncAll, cfg.syncIntervalMinutes * 60 * 1000);
});

// 사이트 → 봇 API
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  if (req.get('x-api-secret') !== API_SECRET) return res.status(401).json({ error: 'unauthorized' });
  next();
});
app.get('/health', (_, res) => res.send('ok'));
// 사이트에서 연동/해제가 끝난 직후 호출: { "discordId": "123..." }
app.post('/sync', async (req, res) => {
  const { discordId } = req.body ?? {};
  if (!/^\d{15,25}$/.test(discordId ?? '')) return res.status(400).json({ error: 'bad_discord_id' });
  try { res.json(await applyMember(discordId)); }
  catch (e) { console.error(e); res.status(500).json({ error: 'failed' }); }
});

app.listen(PORT || 3000, () => console.log('API 시작'));
client.login(DISCORD_TOKEN);
