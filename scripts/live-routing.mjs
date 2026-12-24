// Explicit paid evaluation only. Restore a single encrypted default into a
// disposable project. The test harness never reads the Core master key.
import { execFileSync } from 'node:child_process';

export function restoreSelection(root, env, sql) {
  const columns = 'workspace_id,id,name,base_url,model_id,key_ciphertext,key_mask,timeout_seconds,max_retries,enabled,is_default,version';
  const query = `COPY (SELECT workspace_id,id,'evaluation',base_url,model_id,key_ciphertext,
      '****',timeout_seconds,0,enabled,is_default,version
    FROM forma_sys.sys_models WHERE workspace_id='default' AND enabled AND is_default
    AND base_url IN ('https://api.openai.com/v1','https://generativelanguage.googleapis.com/v1beta/openai')) TO STDOUT;`;
  // No command interpolation, local files, stderr or diagnostic output for COPY data.
  let data;
  try {
    data = execFileSync('docker', [
      'compose', '--env-file', '.env', '-f', 'deploy/docker-compose.yml', '--profile', 'full',
      'exec', '-T', 'postgres', 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
      '-U', 'forma_admin', '-d', 'forma', '-c', query,
    ], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (!data.length) throw new Error();
    sql('COPY forma_sys.sys_models (' + columns + ') FROM STDIN;\n' + data.toString('utf8') + '\\.\n');
  } catch {
    throw new Error('无法将已启用的官方默认模型恢复到隔离评测库，请检查本地配置。');
  } finally {
    data?.fill(0);
  }
  const selection = sql("SELECT json_build_object('id',id,'model',model_id,'version',version) FROM forma_sys.sys_models WHERE is_default");
  if (!selection) throw new Error('Missing default model');
  env.FORMA_EVALUATION = selection;
}
