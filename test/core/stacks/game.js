/*
 * The game code whose errors scripts/capture-stacks.mjs throws in each browser, readable and minified. Each case
 * returns the error it caught. The shapes are the ones a game's errors take: a method, a click handler, a
 * callback of the browser, an async function, a class constructor and code made by eval. The eval is indirect:
 * a direct one stops the minifier from renaming anything.
 */
class Player {
  constructor(level) {
    this.level = level
  }
  jump() {
    return this.level.gravity.y
  }
}

function method() {
  return new Player(null).jump()
}

function handler() {
  const button = document.createElement("button")
  let caught = null
  button.addEventListener("click", function () {
    try {
      undefinedFunction()
    } catch (error) {
      caught = error
    }
  })
  button.click()
  return caught
}

function callback() {
  try {
    ;[1].forEach(() => {
      throw new RangeError("level 7 is out of range")
    })
  } catch (error) {
    return error
  }
}

async function loadLevel() {
  await Promise.resolve()
  throw new Error("level file is missing")
}

function asyncCase() {
  return loadLevel().catch((error) => error)
}

function constructorCase() {
  class Enemy {
    constructor() {
      throw new TypeError("enemy has no sprite")
    }
  }
  try {
    new Enemy()
  } catch (error) {
    return error
  }
}

function evalCase() {
  try {
    (0, eval)("(function spawn() { null.x })()")
  } catch (error) {
    return error
  }
}

function caught(run) {
  try {
    return run()
  } catch (error) {
    return error
  }
}

window.stackCases = {
  method: () => caught(method),
  handler,
  callback,
  async: asyncCase,
  constructor: constructorCase,
  eval: evalCase,
}
