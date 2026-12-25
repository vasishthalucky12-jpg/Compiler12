const SANDBOX_IMAGE = process.env.SANDBOX_IMAGE || 'judge0/judge0:1.13.1-extra';

const LANGUAGES = {
  python: {
    image: process.env.PYTHON_IMAGE || SANDBOX_IMAGE,
    filename: 'main.py',
    interactiveCmd: ['python3', '-u', '/code/main.py'],
    batchCmd: ['python3', '/code/main.py'],
  },
  c: {
    image: process.env.C_IMAGE || SANDBOX_IMAGE,
    filename: 'main.c',
    interactiveCmd: ['sh', '-c', 'gcc -O2 /code/main.c -o /tmp/a.out && stdbuf -o0 -i0 /tmp/a.out'],
    batchCmd: ['sh', '-c', 'gcc -O2 /code/main.c -o /tmp/a.out && /tmp/a.out'],
  },
  java: {
    image: process.env.JAVA_IMAGE || SANDBOX_IMAGE,
    filename: 'Main.java',
    interactiveCmd: [
      'sh',
      '-c',
      'PATH="/usr/local/openjdk14/bin:$PATH" javac /code/Main.java -d /tmp && PATH="/usr/local/openjdk14/bin:$PATH" stdbuf -o0 -i0 java -Xmx128m -cp /tmp Main',
    ],
    batchCmd: [
      'sh',
      '-c',
      'PATH="/usr/local/openjdk14/bin:$PATH" javac /code/Main.java -d /tmp && PATH="/usr/local/openjdk14/bin:$PATH" java -Xmx128m -cp /tmp Main',
    ],
  },
  cpp: {
    image: process.env.CPP_IMAGE || SANDBOX_IMAGE,
    filename: 'main.cpp',
    interactiveCmd: ['sh', '-c', 'g++ -O2 /code/main.cpp -o /tmp/a.out && stdbuf -o0 -i0 /tmp/a.out'],
    batchCmd: ['sh', '-c', 'g++ -O2 /code/main.cpp -o /tmp/a.out && /tmp/a.out'],
  },
  javascript: {
    image: process.env.NODE_IMAGE || SANDBOX_IMAGE,
    filename: 'main.js',
    interactiveCmd: ['sh', '-c', 'PATH="/usr/local/node/bin:$PATH" node /code/main.js'],
    batchCmd: ['sh', '-c', 'PATH="/usr/local/node/bin:$PATH" node /code/main.js'],
  },
};

function getLanguageConfig(language) {
  if (typeof language !== 'string' || !Object.prototype.hasOwnProperty.call(LANGUAGES, language)) {
    return null;
  }
  return LANGUAGES[language];
}

module.exports = { LANGUAGES, getLanguageConfig };
