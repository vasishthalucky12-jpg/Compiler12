const SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'judge0/judge0:1.13.1-extra';

const LANGUAGE_CONFIG = {
  python: {
    image: process.env.PYTHON_IMAGE || SANDBOX_IMAGE,
    filename: 'main.py',
    dockerCmd: ['python3', '/code/main.py'],
    localCmd: (file) => ['python', [file]],
  },
  c: {
    image: process.env.C_IMAGE || SANDBOX_IMAGE,
    filename: 'main.c',
    dockerCmd: ['sh', '-c', 'gcc -O2 /code/main.c -o /tmp/a.out && /tmp/a.out'],
    localCmd: (file, dir) => ['sh', ['-c', `gcc -O2 "${file}" -o "${dir}/a.out" && "${dir}/a.out"`]],
  },
  java: {
    image: process.env.JAVA_IMAGE || SANDBOX_IMAGE,
    filename: 'Main.java',
    dockerCmd: [
      'sh',
      '-c',
      'PATH="/usr/local/openjdk14/bin:$PATH" javac /code/Main.java -d /tmp && PATH="/usr/local/openjdk14/bin:$PATH" java -Xmx128m -cp /tmp Main',
    ],
    localCmd: (file, dir) => ['sh', ['-c', `javac "${file}" -d "${dir}" && java -cp "${dir}" Main`]],
  },
  cpp: {
    image: process.env.CPP_IMAGE || SANDBOX_IMAGE,
    filename: 'main.cpp',
    dockerCmd: ['sh', '-c', 'g++ -O2 /code/main.cpp -o /tmp/a.out && /tmp/a.out'],
    localCmd: (file, dir) => ['sh', ['-c', `g++ -O2 "${file}" -o "${dir}/a.out" && "${dir}/a.out"`]],
  },
  javascript: {
    image: process.env.NODE_IMAGE || SANDBOX_IMAGE,
    filename: 'main.js',
    dockerCmd: ['sh', '-c', 'PATH="/usr/local/node/bin:$PATH" node /code/main.js'],
    localCmd: (file) => ['node', [file]],
  },
};

module.exports = { LANGUAGE_CONFIG };
