import json
import os
from pathlib import Path
import subprocess
import tempfile


def check_configs(compose):
    root = Path(__file__).resolve().parents[2]
    base = 'docker-compose.yml'
    slim = 'docker/compose/docker-compose.slim.yml'
    standard = 'docker/compose/docker-compose.standard.yml'
    full = 'docker/compose/docker-compose.full.yml'
    sidecar = 'docker/compose/docker-compose.sidecar.yml'
    env = {key: value for key, value in os.environ.items()
           if not key.startswith(('KENSHIO_', 'COMPOSE_')) and key != 'INSTALL_SANDBOX_PY'}
    with tempfile.TemporaryDirectory() as directory:
        env_file = Path(directory) / 'defaults.env'
        env_file.touch()

        def resolve(files, *, project_dir=True, **overrides):
            command = [*compose, '--env-file', str(env_file)]
            if project_dir and files[0] != base:
                command.extend(('--project-directory', '.'))
            for file in files:
                command.extend(('-f', file))
            return subprocess.run([*command, 'config', '--format', 'json'], cwd=root,
                                  env=env | overrides, capture_output=True, text=True, encoding='utf-8')

        baseline = None
        for files in [(base,), (slim,), (standard,), (full,), (base, sidecar)]:
            uses_sidecar = full in files or sidecar in files
            if files[0] != base:
                # Omitting the repository root must not silently create a new data directory.
                wrong = resolve(files, project_dir=False, KENSHIO_SANDBOX_TOKEN='ci-config-test-token')
                assert wrong.returncode != 0 and 'docker-compose.yml' in wrong.stderr, files
            result = resolve(files)
            if uses_sidecar:
                assert result.returncode != 0 and 'KENSHIO_SANDBOX_TOKEN' in result.stderr, files
                result = resolve(files, KENSHIO_SANDBOX_TOKEN='ci-config-test-token')
            assert result.returncode == 0, (files, result.stderr)
            config = json.loads(result.stdout)
            if baseline is None:
                baseline = config
            assert config['name'] == baseline['name'], files
            assert config['volumes'] == baseline['volumes'], files
            assert set(config['services']) == ({'bot', 'sandbox'} if uses_sidecar else {'bot'}), files
            bot = config['services']['bot']
            assert Path(bot['build']['context']) == root, files
            assert bot['build']['target'] == ('slim' if slim in files else 'full'), files
            assert bot['build']['args']['INSTALL_SANDBOX_PY'] == ('false' if slim in files else 'true'), files
            assert bot['user'] == '1000:1000' and bot['read_only'] is True, files
            assert bot['security_opt'] == baseline['services']['bot']['security_opt'], files
            assert int(bot['mem_limit']) == (1 if slim in files else 2) * 1024 ** 3, files
            mounts = {v['target']: v.get('source') for v in bot['volumes']}
            assert mounts['/app/data'] == str(root / 'data') and mounts['/app/plugins'] == str(root / 'plugins'), files
            assert mounts['/app/core'] == 'kenshio-core' and mounts['/app/data/workspaces'] == 'kenshio-workspaces', files
            assert {(port['host_ip'], port['target'], int(port['published'])) for port in bot['ports']} == {
                ('127.0.0.1', 5340, 5340), ('127.0.0.1', 6199, 6199),
            }, files
            tmpfs = next(volume['tmpfs'] for volume in bot['volumes'] if volume['target'] == '/tmp')
            assert int(tmpfs['size']) == 256 * 1024 * 1024 and tmpfs['mode'] == 0o1777, files
            if uses_sidecar:
                sandbox = config['services']['sandbox']
                assert Path(sandbox['build']['context']) == root / 'docker' / 'sandbox', files
                assert any(v['target'] == '/workspaces' and v['source'] == 'kenshio-workspaces'
                           for v in sandbox['volumes']), files
                assert config['networks']['sandbox_net']['internal'] is True
                assert set(sandbox['networks']) == {'sandbox_net'}
                assert sandbox['environment']['SANDBOX_TOKEN'] == bot['environment']['KENSHIO_SANDBOX_TOKEN']

            env_file.write_text('KENSHIO_HOST_PORT=5534\nCOMPOSE_PROJECT_NAME=demo-project\n', encoding='utf-8')
            try:
                custom = resolve(files, KENSHIO_SANDBOX_TOKEN='ci-config-test-token')
                assert custom.returncode == 0, (files, custom.stderr)
                rendered = json.loads(custom.stdout)
                assert rendered['name'] == 'demo-project', files
                assert rendered['volumes']['kenshio-workspaces']['name'] == 'demo-project_kenshio-workspaces', files
                assert any(p['target'] == 5340 and int(p['published']) == 5534
                           for p in rendered['services']['bot']['ports']), files
            finally:
                env_file.write_text('', encoding='utf-8')

        result = resolve((base,), KENSHIO_BOT_TARGET='slim', KENSHIO_ONEBOT_BIND_IP='127.0.0.2',
                         KENSHIO_ONEBOT_PORT='6200')
        assert result.returncode == 0, result.stderr
        bot = json.loads(result.stdout)['services']['bot']
        assert bot['build']['target'] == 'slim' and 'KENSHIO_BGE_M3_DIR' not in bot['environment']
        onebot = next(port for port in bot['ports'] if port['target'] == 6199)
        assert onebot['host_ip'] == '127.0.0.2' and int(onebot['published']) == 6200


if __name__ == '__main__':
    check_configs([os.environ['COMPOSE_EXE']] if 'COMPOSE_EXE' in os.environ else ['docker', 'compose'])
