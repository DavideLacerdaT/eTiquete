import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

export async function verifyKit(root) {
  const manifest = JSON.parse(await readFile(new URL('upstream.json', root), 'utf8'));
  for (const [file, expected] of Object.entries(manifest.files)) {
    const bytes = await readFile(new URL(file, root));
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (actual !== expected) {
      throw new Error('Massa, perfil ou verificador oficial alterado: ' + file);
    }
  }
  const verifier = (await readFile(new URL('verificador/verificar.py', root), 'utf8')).replace(
    "adaptador.get('verification_url', adaptador['base_url'])",
    "adaptador['base_url']",
  );
  if (createHash('sha256').update(verifier).digest('hex') !== manifest.verifierSha256) {
    throw new Error('Invariantes oficiais alteradas; somente a URL de inspeção pode diferir.');
  }
  return manifest;
}
