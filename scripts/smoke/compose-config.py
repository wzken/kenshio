import json
import os
from pathlib import Path
import subprocess
import tempfile


def check_configs(compose):
    root = Path(__file__).resolve().parents[2]
    base = 'docker-compose.yml'
    full = 'docker-compose.full.yml'
    sidecar = 'docker-compose.sidecar.yml'
    keys = ('KENSHIO_BOT_TARGET', 'KENSHIO_WEBUI_BIND_IP', 'KENSHIO_ONEBOT_BIND_IP',
            'KENSHIO_HOST_PORT', 'KENSHIO_ONEBOT_PORT', 'KENSHIO_SANDBOX_TOKEN',
            'KENSHIO_SANDBOX_URL', 'KENSHIO_BGE_M3_DIR')
    env = {key: value for key, value in os.environ.items() if key not in keys}
    with tempfile.TemporaryDirectory() as directory:
        env_file = Path(directory) / 'defaults.env'
        env_file.touch()

        def resolve(files, **overrides):
            command = [*compose, '--env-file', str(env_file)]
            for file in files:
                command.extend(('-f', file))
            return subprocess.run([*command, 'config', '--format', 'json'], cwd=root,
                                  env=env | overrides, capture_output=True, text=True, encoding='utf-8')

        for files in [(base,), ('docker-compose.slim.yml',), ('docker-compose.standard.yml',),
                      (full,), (base, sidecar)]:
            uses_sidecar = full in files or sidecar in files
            result = resolve(files)
            if uses_sidecar:
                assert result.returncode != 0 and 'KENSHIO_SANDBOX_TOKEN' in result.stderr, files
                result = resolve(files, KENSHIO_SANDBOX_TOKEN='ci-config-test-token')
            assert result.returncode == 0, (files, result.stderr)
            config = json.loads(result.stdout)
            assert set(config['services']) == ({'bot', 'sandbox'} if uses_sidecar else {'bot'}), files
            bot = config['services']['bot']
            assert {(port['host_ip'], port['target'], int(port['published'])) for port in bot['ports']} == {
                ('127.0.0.1', 5340, 5340), ('127.0.0.1', 6199, 6199),
            }, files
            tmpfs = next(volume['tmpfs'] for volume in bot['volumes'] if volume['target'] == '/tmp')
            assert int(tmpfs['size']) == 256 * 1024 * 1024 and tmpfs['mode'] == 0o1777, files
            if uses_sidecar:
                sandbox = config['services']['sandbox']
                assert config['networks']['sandbox_net']['internal'] is True
                assert set(sandbox['networks']) == {'sandbox_net'}
                assert sandbox['environment']['SANDBOX_TOKEN'] == bot['environment']['KENSHIO_SANDBOX_TOKEN']

        result = resolve((base,), KENSHIO_BOT_TARGET='slim', KENSHIO_ONEBOT_BIND_IP='127.0.0.2',
                         KENSHIO_ONEBOT_PORT='6200')
        assert result.returncode == 0, result.stderr
        bot = json.loads(result.stdout)['services']['bot']
        assert bot['build']['target'] == 'slim' and 'KENSHIO_BGE_M3_DIR' not in bot['environment']
        onebot = next(port for port in bot['ports'] if port['target'] == 6199)
        assert onebot['host_ip'] == '127.0.0.2' and int(onebot['published']) == 6200


if __name__ == '__main__':
    check_configs([os.environ['COMPOSE_EXE']] if 'COMPOSE_EXE' in os.environ else ['docker', 'compose'])
