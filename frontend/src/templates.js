export const LANGUAGE_TEMPLATES = {
  python: {
    label: 'Python 3',
    filename: 'main.py',
    monacoLanguage: 'python',
    code: `import sys

name = sys.stdin.read().strip() or "World"
print(f"Hello, {name}!")
`,
  },
  c: {
    label: 'C (gcc)',
    filename: 'main.c',
    monacoLanguage: 'c',
    code: `#include <stdio.h>

int main(void) {
    char name[64];
    if (scanf("%63s", name) == 1) {
        printf("Hello, %s!\\n", name);
    } else {
        printf("Hello, World!\\n");
    }
    return 0;
}
`,
  },
  java: {
    label: 'Java (JDK 21)',
    filename: 'Main.java',
    monacoLanguage: 'java',
    code: `import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner sc = new Scanner(System.in);
        String name = sc.hasNextLine() ? sc.nextLine().trim() : "World";
        if (name.isEmpty()) name = "World";
        System.out.println("Hello, " + name + "!");
    }
}
`,
  },
  cpp: {
    label: 'C++ (g++)',
    filename: 'main.cpp',
    monacoLanguage: 'cpp',
    code: `#include <iostream>
#include <string>
using namespace std;

int main() {
    string name;
    if (getline(cin, name) && !name.empty()) {
        cout << "Hello, " << name << "!" << endl;
    } else {
        cout << "Hello, World!" << endl;
    }
    return 0;
}
`,
  },
  javascript: {
    label: 'JavaScript (Node.js)',
    filename: 'main.js',
    monacoLanguage: 'javascript',
    code: `const fs = require('fs');
const input = fs.readFileSync(0, 'utf8').trim();
console.log(\`Hello, \${input || 'World'}!\`);
`,
  },
};
