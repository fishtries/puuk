// Screen coordinates run from the status bar to the bottom of the hero.
// The header reflection and the folds must see the same moving light.
const loadingSweep = `
uniform float loading;
float sweepAt(vec2 point, float ridge){
  float path=point.x+.24*(point.y-.5)+.07*sin(6.6*point.y+2.7*point.x)-.06*ridge;
  float travel=mix(loading,smoothstep(0.,1.,loading),.35);
  float center=mix(-.29,1.29,travel);
  float fade=smoothstep(0.,.30,loading)*(1.-smoothstep(.70,1.,loading));
  return fade*(1.-smoothstep(0.,.70,abs(path-center)));
}
`;

const distantHeight = '0.68';
const curtain = `
${loadingSweep}
uniform float verticalScale;
uniform bool distant;
// Both curtains use the same material, viewed from opposite sides and at
// different depths. The distant surface covers the upper part of the hero.
vec2 curtainPoint(){
  if(distant) return vec2(1.-uv.x,.59+(uv.y*${distantHeight}-.30)*1.31*verticalScale);
  return vec2(uv.x,.50+(uv.y-.56)*verticalScale);
}
vec3 lightOnFolds(vec3 energy){
  vec2 point=uv;
  if(distant){
    point.y*=${distantHeight};
    energy*=.64*smoothstep(.02,.20,point.y)*(1.-smoothstep(.42,.66,point.y));
  }
  if(loading<=0.) return energy;
  float peak=max(0.,max(energy.r,max(energy.g,energy.b)));
  float ridge=smoothstep(.04,1.3,peak);
  float shine=sweepAt(point,ridge);
  return energy*(1.+shine*(.82+1.02*shine))
         +vec3(1.,.94,.87)*peak*shine*shine*(.05+.19*ridge);
}
`;

export const volumeAmber = `
precision highp float;varying highp vec2 uv;uniform float timeAngle;
${curtain}
float sq(float x){return x*x;}
float pow3(float x){return x*x*x;}
float pow10(float x){float x2=x*x;float x4=x2*x2;return x4*x4*x2;}
void main(){
  vec2 p=curtainPoint();
  float t=3.*timeAngle+6.28318530718*773./960.;
  float c=cos(t),s=sin(t),s2=sin(2.*t);
  float shear=.14+.13*cos(3.9*p.x+t);
  float bend=.038*sin(6.6*p.x+2.7*p.y-t)+.014*sin(13.*p.x+4.4*p.y+t);
  float u=p.x+shear*(p.y-.50)+bend;
  vec3 energy=vec3(0.);
  const int samples=20;
  for(int i=0;i<samples;i++){
    float z=(float(i)+.5)/float(samples);
    float x=(u-.5)*(1.+.27*(z-.5))+.5+.10*(z-.5)*c;
    float deep=1.-smoothstep(.15,.83,z);
    float sweep=.49-.44*(x-.35)+.070*sin(6.0*x-1.6+.95*s)+.039*sin(10.*x+1.06*c)-.067*(2.*smoothstep(.34,.66,x-.135*s)-1.);
    float fore=.665+.111*sin(5.2*x-.95+.93*c)-.032*x+.031*sin(9.*x-.93*s2);
    float seam=mix(fore,sweep,deep)+.020*sin(7.*z+5.*x+t)+.021*(z-.5)*s2;
    float roll=13.*x+2.45*sin(5.2*x-t+2.7*z)+2.9*z-t;
    seam+=(.018+.023*deep)*sin(roll)+.019*sin(6.7*x-2.*t+2.4*z);
    float h=seam-p.y;
    float drift=x+.042*sin(6.3*x+4.*z-t)+h*(.09*sin(4.*x+t)+.08*z);
    float textureA=.5+.5*sin(37.*drift+2.4*sin(15.*drift+.70*s)+1.2*z+.43*c);
    float textureB=.5+.5*sin(81.*drift+2.9*sin(17.*drift-.8*c)+1.7*z-.75*s);
    float broad=.5+.5*cos(8.7*x-2.*t+2.2*z+.82*sin(3.*x+t));
    float position=mix(.18+.19*s,.72+.18*c,deep);
    float weight=(.13+.87*exp(-sq((x-position)/.35)))*(.52+.70*broad);
    float depthDensity=.14+.93*exp(-sq((z-.16)/.18))+.91*exp(-sq((z-.84)/.20));
    float height=.083+.087*broad+.044*textureA;
    float softness=.012+.014*(1.-broad)+.013*(1.-deep);
    float core=exp(-sq(h/softness));
    float haze=exp(-sq(h/(.102+.033*broad)));
    float ray=exp(-max(h,0.)/height)*smoothstep(-.044,.045,h);
    float flame=.5+.5*sin(18.*drift+1.48*sin(6.*x-1.15*c)+z*3.+t);
    float flute=.13+.33*textureA*textureA+.41*pow3(textureB)+.50*flame*flame;
    float sweepPhase=7.6*x-2.*t+2.9*z+1.15*sin(3.1*x+t+z);
    float passing=pow(.5+.5*cos(sweepPhase),2.6);
    float facet=.5+.5*cos(roll-.37*sin(2.*t+z));
    float glint=passing*(.30+1.26*facet*facet);
    float narrow=exp(-sq(h/(.010+.006*(1.-facet))));
    float afterglow=exp(-sq(h/(.055+.045*passing)));
    float ridge=.33+.35*broad+.66*glint;
    vec3 gas=mix(vec3(1.64,.077,.047),vec3(1.68,.22,.038),facet*passing);
    float movingRay=(.53+1.05*facet*passing)*flute+.26*glint*textureB;
    float pleat=pow10(.5+.5*cos(24.*drift+1.6*sin(8.*drift+t)+4.*z-t));
    float shaftFalloff=exp(-max(h,0.)/(.12+.10*facet))*smoothstep(-.012,.045,h);
    vec3 radiance=vec3(2.94,1.31,.27)*pleat*shaftFalloff*glint*.74
                  +vec3(2.42,1.08,.16)*core*ridge
                  +gas*haze*.54
                  +vec3(2.40,.56,.091)*movingRay*ray
                  +vec3(3.45,2.38,.67)*narrow*glint*1.50
                  +vec3(1.88,.43,.060)*afterglow*(.16+.42*glint);
    energy+=3.38*weight*depthDensity*radiance;
  }
  energy/=float(samples);
  gl_FragColor=vec4(sqrt(max(lightOnFolds(energy),vec3(0.))*.125),1.);
}
`;

export const volume = `
precision highp float;varying highp vec2 uv;uniform float timeAngle;
${curtain}
float sq(float x){return x*x;}
float pow3(float x){return x*x*x;}
float pow4(float x){float x2=x*x;return x2*x2;}
float pow5(float x){float x2=x*x;return x2*x2*x;}
float pow7(float x){float x2=x*x;float x4=x2*x2;return x4*x2*x;}
float pow8(float x){float x2=x*x;float x4=x2*x2;return x4*x4;}
float pow10(float x){float x2=x*x;float x4=x2*x2;return x4*x4*x2;}

vec3 ribbonEval(vec2 p,float z,float cold,float baseWeight,float offset,float t0,float c0,float s0,float s20,float u0,out float signedRidge){
  float ang=timeAngle;
  vec3 current=vec3(0.);
  float t=t0,c=c0,s=s0,s2=s20,u=u0;
  if(cold>0.){
    float clock=7.-4.*cos(ang);
    // Project the pill's interference field onto the depth and width of the curtain.
    vec2 sampleUV=vec2(p.x,z*.48+.12);
    float depth=1.+.65*sampleUV.y;
    vec2 coord=vec2(9.+(sampleUV.x-.5)*5.65/depth+.38*sampleUV.y,4.+sampleUV.y*7.65/depth);
    float a=sin(dot(coord,vec2(1.73,1.15))+.4+.55*clock);
    float b=sin(dot(coord,vec2(-1.22,2.63))+2.7-.73*clock);
    float cWave=sin(dot(coord,vec2(3.65,-1.04))+4.1+.83*clock);
    float f=sin(dot(coord,vec2(.72,-1.24))+3.2-.35*clock);
    current=vec3(.62*a+.38*b,.61*f-.39*cWave,smoothstep(.09,.9,.46+.34*a-.23*b+.17*f+.12*sin(ang+5.*p.x+z)));
    t=t0+cold*(.29*sin(ang)+.14*current.y);
    c=cos(t);s=sin(t);s2=sin(2.*t);
    float shear=.14+.13*cos(3.9*p.x+t);
    float bend=.038*sin(6.6*p.x+2.7*p.y-t)+.014*sin(13.*p.x+4.4*p.y+t);
    u=p.x+shear*(p.y-.50)+bend+cold*(.031*current.x+.019*current.y);
  }
    // Look through a luminous volume. Every depth slice spans the entire image.
    float x=(u-.5)*(1.+.27*(z-.5))+.5+.10*(z-.5)*c;
    float deep=1.-smoothstep(.15,.83,z);
    float sweep=.49-.44*(x-.35)+.070*sin(6.0*x-1.6+.95*s)+.039*sin(10.*x+1.06*c)-.067*(2.*smoothstep(.34,.66,x-.135*s)-1.);
    float fore=.665+.111*sin(5.2*x-.95+.93*c)-.032*x+.031*sin(9.*x-.93*s2);
    float seam=mix(fore,sweep,deep)+.020*sin(7.*z+5.*x+t)+.021*(z-.5)*s2;
    float roll=13.*x + 2.45*sin(5.2*x-t+2.7*z) + 2.9*z - t;
    float fold=sin(roll);
    seam+=(.018+.023*deep)*fold+.019*sin(6.7*x-2.*t+2.4*z);
    seam+=cold*(.023*current.x+.015*current.y+.011*sin(5.6*x+z+ang));
    signedRidge=seam-p.y;
    float h=signedRidge*baseWeight+offset;
    float drift=x+.042*sin(6.3*x+4.*z-t)+h*(.09*sin(4.*x+t)+.08*z);
    float textureA=.5+.5*sin(37.*drift+2.4*sin(15.*drift+.70*s)+1.2*z+.43*c);
    float textureB=.5+.5*sin(81.*drift+2.9*sin(17.*drift-.8*c)+1.7*z-.75*s);
    float broad=.5+.5*cos(8.7*x-2.*t+2.2*z+.82*sin(3.*x+t));
    float position=mix(.18+.19*s,.72+.18*c,deep);
    float weight=(.13+.87*exp(-sq((x-position)/.35)))*(.52+.70*broad);
    float depthDensity=.14+.93*exp(-sq((z-.16)/.18))+.91*exp(-sq((z-.84)/.20));
    float height=.083+.087*broad+.044*textureA+cold*(.035+.032*current.z);
    float softness=.012+.014*(1.-broad)+.013*(1.-deep);
    float core=exp(-sq(h/softness));
    float haze=exp(-sq(h/(.102+.033*broad)));
    float ray=exp(-max(h,0.)/height)*smoothstep(-.044,.045,h);
    float flame=.5+.5*sin(18.*drift+1.48*sin(6.*x-1.15*c)+z*3.+t);
    float flute=.13+.33*textureA*textureA+.41*pow3(textureB)+.50*flame*flame;
    // A broad travelling light passes over crests that face different directions.
    float sweepPhase=7.6*x-2.*t+2.9*z+1.15*sin(3.1*x+t+z);
    float passing=pow(.5+.5*cos(sweepPhase),2.6);
    float facet=.5+.5*cos(roll-.37*sin(2.*t+z));
    passing=mix(passing,.40*passing+.68*current.z,cold);
    float glint=passing*(.30+1.26*facet*facet);
    float narrow=exp(-sq(h/(.010+.006*(1.-facet))));
    float afterglow=exp(-sq(h/(.055+.045*passing)));
    float ridge=.33+.35*broad+.66*glint;
    vec3 wick=mix(vec3(2.42,1.08,.16),vec3(.26,1.64,1.55),cold);
    vec3 hot=mix(vec3(3.45,2.38,.67),vec3(1.37,2.72,2.60),cold);
    vec3 ember=mix(vec3(1.64,.077,.047),vec3(1.68,.22,.038),facet*passing);
    vec3 gas=mix(ember,vec3(.028,.53,.68),cold);
    vec3 shaft=mix(vec3(2.40,.56,.091),vec3(.105,1.36,1.22),cold);
    vec3 skirt=mix(vec3(1.88,.43,.060),vec3(.095,1.21,1.31),cold);
    float movingRay= (.53+1.05*facet*passing)*flute + .26*glint*textureB;
    float pleat=pow10(.5+.5*cos(24.*drift+1.6*sin(8.*drift+t)+4.*z-t));
    float shaftFalloff=exp(-max(h,0.)/(.12+.10*facet))*smoothstep(-.012,.045,h);
    vec3 bead=mix(vec3(2.94,1.31,.27),vec3(.55,1.83,1.68),cold);
    vec3 radiance=bead*pleat*shaftFalloff*glint*.74+wick*core*ridge+gas*haze*.54+shaft*movingRay*ray
                  +hot*narrow*glint*1.50+skirt*afterglow*(.16+.42*glint);
    return 3.38*weight*depthDensity*radiance;}

vec3 ribbon(vec2 p,float z,float cold,float baseWeight,float offset,out float signedRidge){
  float t0=3.*timeAngle+6.28318530718*773./960.;
  return ribbonEval(p,z,cold,baseWeight,offset,t0,0.,0.,0.,0.,signedRidge);
}


float bell(float x){return exp(-x*x);}
float ease(float x){return smoothstep(0.,1.,x);}
vec3 caustic(vec2 p,float ang){
  float t=7.-4.*cos(ang);
  vec2 uvW=vec2(.5+.86*(p.x-.5),.04+.47*p.y);
  // At a swaying crest the surface turns while the refracted light continues across it.
  float turning=pow4(abs(cos(ang)));
  uvW+=turning*vec2(.027*sin(2.*ang+.47+1.1*p.y),.015*sin(2.*ang-.36+.9*p.x));
  float depth=1.+.65*uvW.y;
  vec2 coord=vec2(9.+(uvW.x-.5)*5.65/depth+.38*uvW.y,4.+uvW.y*(364./168.)*7.65/depth);
  float a=sin(dot(coord,vec2(1.73,1.15))+.4+.55*t);
  float b=sin(dot(coord,vec2(-1.22,2.63))+2.7-.73*t);
  float c=sin(dot(coord,vec2(3.65,-1.04))+4.1+.83*t);
  float d=sin(dot(coord,vec2(3.12,4.05))+1.8-.96*t);
  float e=sin(dot(coord,vec2(-5.91,4.83))+.6+.67*t);
  float f=sin(dot(coord,vec2(.72,-1.24))+3.2-.35*t);
  float g=sin(dot(coord,vec2(6.8,8.18))+.3-.95*t);
  float k=sin(dot(coord,vec2(-9.45,3.15))+1.8+1.17*t);
  vec2 q=coord+vec2(.23*a+.142*b+.09*c+.072*d+.031*e+.029*g+.013*k,
                   .248*f-.126*c+.118*b+.063*d+.033*e-.026*g+.016*k);
  float first=32.,second=32.,third=32.;vec2 s1=vec2(0.),s2=vec2(0.);
  for(int i=-1;i<=1;i++)for(int j=-1;j<=1;j++){
    vec2 cell=floor(q)+vec2(float(i),float(j));
    vec4 random=fract(sin(dot(cell,vec2(19.73,27.12))+vec4(0.,2.,4.,6.))*4321.4);
    vec4 v=vec4(cell+.13+.74*random.xy,6.283*random.zw);
    vec2 center=v.xy+vec2(.19*sin(.56*t+v.z)+.075*cos(.29*t+v.w),.18*cos(.49*t+v.w)+.07*sin(.38*t+v.z));
    vec2 delta=q-center;float ds=dot(delta,delta);
    if(ds<first){third=second;second=first;s2=s1;first=ds;s1=center;}
    else if(ds<second){third=second;second=ds;s2=center;}
    else third=min(third,ds);
  }
  float gap=sqrt(second)-sqrt(first);
  vec2 normal=normalize(s2-s1+.00001);
  float across=dot(normal,vec2(.78+.22*b,.42+.18*f));
  float isolated=ease((third-second)/.23);
  float facing=mix(.64,abs(across),isolated);
  float lit=ease(.40+.42*a-.34*b+.25*d+.14*g);
  float focus=ease(.05+.73*lit+.30*facing-.14*f+.12*c);
  float rim=bell(gap/(.063+.075*(1.-focus)));
  float spill=bell(gap/((.195+.09*(1.-focus))*(1.+.49*across*isolated)));
  float lens=pow(rim,.82)*(.30+.92*focus*focus)+.22*spill*(.4+.6*lit);
  return vec3(lens,rim,focus);}
vec3 shore(vec2 p,float layer,float phase){
  float ridge;
  ribbon(p,layer,1.,1.,0.,ridge);
  float ang=timeAngle;
  float beat=2.*ang-4.7*p.x+.48*sin(4.3*p.x+phase)+phase;
  float pull=.5+.5*cos(beat+.38*cos(beat));
  float weaker=.81+.19*cos(ang-.8*p.x+phase);
  float surge=pow(pull,1.25)*weaker;
  float spread=(.014+.160*surge)*(.87+.13*sin(6.2*p.x+.6*sin(ang)+phase));
  float fingers=sin(16.*p.x+phase+.9*sin(2.*ang)+1.15*sin(8.1*p.x-ang+phase));
  float front=spread+(.004+.009*surge)*fingers;
  float d=ridge-front;
  // Refraction follows the fabric; across the hem its footprint stretches on the incoming tide.
  vec2 sampleAt=vec2(.10+.95*p.x+.028*sin(beat)+.07*layer,
                     .13+.18*layer+2.55*(ridge-.38*front));
  vec3 refracted=caustic(sampleAt,ang);
  float lip=exp(-sq(d/(.011+.011*surge)));
  float shoulder=exp(-sq((d+.016)/(.038+.017*surge)));
  float wet=smoothstep(-.035,.016,ridge)*(1.-smoothstep(-.012,.035,d));
  float returning=smoothstep(-1.,.75,sin(beat));
  float residue=returning*exp(-sq((d-.028)/(.042+.022*surge)));
  float face=.70+.30*cos(6.7*p.x+1.0*ang+phase);
  float strength=face*(.30+1.02*surge);
  vec3 crest=vec3(1.05,1.55,1.30)*lip*(.14+.52*refracted.y+.63*refracted.z);
  vec3 wash=vec3(.05,.53,.51)*shoulder*.35;
  vec3 threads=vec3(.70,1.73,1.53)*(wet+.35*residue)*refracted.x;
  return strength*(crest+wash+threads);
}
vec3 tideLight(vec2 p){
  return shore(p,.17,.25)+.64*shore(p,.82,-1.38);
}

float stroke(float age){
    float attack=smoothstep(0.,.28,age)*(1.-smoothstep(.25,.97,age));
    float rebound=smoothstep(.52,.86,age)*(1.-smoothstep(.85,1.46,age));
    return attack-.31*rebound;
}
float pressure(float time){
    return stroke(mod(time,8.))+.73*stroke(mod(time-2.65,8.))
         +.97*stroke(mod(time-3.96,8.))+.64*stroke(mod(time-6.68,8.));
}

// Motion in the other seven genre artworks. Each surface gives a signed
// distance from the same depth slice, so even a mid-transition tap bends
// one curtain. All oscillators complete whole cycles in the source loop.
uniform vec4 genres; // rock, folk & country, funk & disco, R&B & soul
uniform vec3 styles; // jazz, reggae, soundtracks
uniform vec3 clocks; // 28, 32, 44 seconds

// Swaying shadows break up the sunlight on the folk curtain.
float leaves(vec2 p, float t) {
  vec2 q = vec2(6.6, 7.9) * p;
  q.x += .35*sin(q.y + t) + .14*sin(2.5*q.y - 3.*t);
  vec2 cell = floor(q);
  vec2 f = fract(q) - .5;
  float seed = fract(sin(dot(cell, vec2(58.33, 7.45)))*721.41);
  float angle = seed*6.28 + .46*sin(2.*t + seed*9. + p.y);
  vec2 axis = vec2(cos(angle),sin(angle));
  float u = dot(f,axis);
  float v = dot(f,vec2(-axis.y,axis.x)) + .41*u*u;
  float blade = 1.-smoothstep(.05, 1., abs(v)*6.8 + sq(u*2.95));
  return blade*smoothstep(.25,.7,seed);
}

float genreSurface(vec2 p, float z, out float light, out float fiber) {
  float t = timeAngle;
  float x = p.x;
  float side = smoothstep(.19,.81,z);
  float depth = z-.5;
  float crest = 0.;
  light = 0.;
  fiber = 0.;
  if (genres.x > 0.) {
    // Rock: cold smoke winds round a warm moving eye.
    float a = clocks.x;
    vec2 d = p - vec2(.53+.22*sin(a), .43+.12*cos(2.*a));
    float r = length(d);
    float twist = 2.65*exp(-5.2*r)*sin(3.*a + 1.7*z) + .32*cos(2.*a+z);
    float u = x + dot(d,vec2(cos(twist)-1.,-sin(twist)));
    float eddy = 10.*u+2.3*sin(6.*u+4.*a+2.1*z)-5.*a;
    crest += genres.x*(.48+.24*depth + .13*sin(6.3*u+2.*a+2.*z)
             + .077*sin(eddy) + .045*sin(17.*u-3.*a+4.*z));
    light += genres.x*(.57+.74*sq(cos(.5*eddy))+.55*exp(-sq((r-.19)/.12)));
    fiber += genres.x*sin(39.*u+3.*sin(eddy)+9.*a+4.*z);
  }
  if (genres.y > 0.) {
    // Folk: two banks of light under the same travelling gust.
    float a = clocks.y;
    float breeze = sin(4.2*x-2.*a+.56*sin(3.*a)) + .4*sin(11.*x+3.*a);
    float u = x + .072*breeze + .07*depth;
    crest += genres.y*(.51+.155*depth+.087*breeze+.052*cos(7.*u+2.*z+a)
             +.034*sin(15.*u+2.7*z-3.*a));
    light += genres.y*(.55+.53*sq(sin(4.*u+2.*a+z)));
    fiber += genres.y*sin(32.*u+2.7*breeze+2.*z);
  }
  if (genres.z > 0.) {
    // Funk: tight cyan ripples race under a syncopated crest.
    float swing = 3.*t+.45*sin(6.*t)+.12*sin(12.*t);
    float beat = 8.5*x-swing+1.1*sin(5.*x+2.*t)+1.4*z;
    crest += genres.z*(.51+.23*depth+.082*sin(beat)+.033*sin(2.*beat+3.*t)
             + .045*cos(5.*x+4.*t+z));
    light += genres.z*(.62+.55*sq(cos(beat-3.*t)));
    fiber += genres.z*sin(29.*x+2.*beat-4.*t);
  }
  if (genres.w > 0.) {
    // R&B: two overlapping, diagonally sliding folds of satin.
    float sway = .22*sin(t+.38)+.06*sin(2.*t);
    float u = x-sway;
    float upper = .55-.31*x+.069*sin(5.4*u+.8+.54*sin(t))+.075*cos(t);
    float lower = .55+.195*x+.06*cos(5.6*u+1.2)+.056*sin(t+1.4);
    crest += genres.w*(mix(upper,lower,side)+.033*sin(8.*u+4.*z-2.*t));
    light += genres.w*(.28+.95*sq(cos(3.2*u+z*1.8+t))+.25*(1.-side));
    fiber += genres.w*cos(15.*u+4.*z+2.*t);
  }
  if (styles.x > 0.) {
    // Jazz: amber fans pivot independently, like crossing stage lights.
    float a = clocks.z;
    float u = x+.37*(p.y-.54)*sin(3.*a+3.*z);
    float fan = 4.5*u+1.82*sin(2.*a+z*2.)+1.35*z;
    crest += styles.x*(.5+.21*depth+.116*sin(fan+2.*a)
             +.065*cos(9.*u-3.*a+z*3.)+.035*sin(3.*u+5.*a));
    light += styles.x*(.31+1.22*pow4(abs(cos(fan)))+.25*sq(sin(8.*u+4.*a)));
    fiber += styles.x*sin(2.8*fan+3.7*sin(fan)+4.*a);
  }
  if (styles.y > 0.) {
    // Reggae: a relaxed offbeat lifts the second ridge after the first.
    float sway = 2.*t+.56*sin(2.*t-.8);
    float beat = 6.8*x+sway+.9*sin(4.8*x-t)-1.15*z;
    crest += styles.y*(.49+.245*depth+.097*sin(beat)
             +.043*sin(2.*beat-.67)+.045*sin(4.*t-1.7*z));
    light += styles.y*(.65+.48*sq(sin(beat-2.*t+z)));
    fiber += styles.y*cos(23.*x+beat+3.*t);
  }
  if (styles.z > 0.) {
    // Soundtracks: long luminous swells spread out from a moving centre.
    float u = x-.5-.21*sin(t);
    float focus = sqrt(u*u+.024);
    float swell = 8.*focus-2.*t+1.1*z;
    crest += styles.z*(.49+.25*depth+.102*cos(swell)
             +.067*sin(t+2.5*z)+.036*cos(13.*x+t+2.*z));
    light += styles.z*(.54+.7*sq(cos(.5*swell))+.2*cos(t+z));
    fiber += styles.z*sin(23.*focus-4.*t+3.*z);
  }
  return crest;
}

vec3 genreLight(float h, float z, float light, float fiber, vec3 color, vec3 hem) {
  float facing = .5+.5*fiber;
  float width = .016+.013*(1.-facing)+.016*(genres.w+styles.x);
  float edge = exp(-sq(h/width));
  float veil = exp(-sq(h/.106));
  float shaft = smoothstep(-.012,.037,h)*exp(-max(h,0.)/(.124+.06*facing));
  float density = .16+exp(-sq((z-.16)/.195))+exp(-sq((z-.84)/.197));
  float silk = genres.w+styles.x;
  float strands = mix(.14+.61*facing*facing,.08+.16*facing,silk);
  return density*light*(hem*edge*(1.32+.48*facing)
          +color*(veil*.83+shaft*strands)) + color*.08*veil;
}

uniform vec3 first, second;
void main(){
  float amber=first.x, electronic=first.y, hip=first.z;
  float pop=second.x, latinWeight=second.y, ambient=second.z;
  float baseWeight=amber+ambient;
  float phase=timeAngle+6.28318530718*270./2880.;
  vec2 p=curtainPoint();
  vec2 normal;
  float r,cap,push,fall,side,direct,radial;
  if(hip>0.){
    // Project the same tilted cone as the Hip-Hop artwork onto the full header.
    vec2 delta=(p-vec2(.835,.144))*vec2(1.,1.16);
    vec2 cone=vec2(dot(delta,vec2(.95233,-.30506)),dot(delta,vec2(.30506,.95233))/.65)*1.24;
    r=length(cone);
    normal=cone/max(r,.0001);
    float seconds=timeAngle*(24./6.28318530718);
    cap=pressure(seconds);
    float delayed=seconds-1.94*max(0.,r-.16);
    push=pressure(delayed);
    fall=pressure(delayed-.10);
    side=smoothstep(.18,.48,r)*(1.-smoothstep(1.18,1.70,r));
    direct=dot(normal,vec2(-.83,-.39));
    radial=r-.11*push*side;
  }
  float approach,lift,lx,ly,rx,ry,originalY;
  vec2 glintDirection;
  if(pop>0.){
    float popPhase=timeAngle+.18;
    approach=.5+.5*sin(popPhase-.4);
    lift=cos(popPhase);
    lx=.045+.36*approach; ly=.16+.067*lift;
    rx=1.04-.46*approach; ry=.215-.063*lift;
    // Once the two centers meet the sheet continues on its curved tangent.
    float joined=smoothstep(.15,.83,approach);
    float carry=(.34+.66*joined);
    float travel=2.*popPhase-2.45;
    float glideX=.064*carry*sin(travel);
    float glideY=.034*carry*cos(travel);
    lx+=glideX; rx+=glideX;
    ly+=glideY; ry+=glideY;
    glintDirection=vec2(cos(2.*popPhase-.89),sin(2.*popPhase-.89));
    originalY=(p.y-.125)/1.56;
  }
  float extra = dot(genres,vec4(1.))+dot(styles,vec3(1.));
  float foliage = genres.y > 0. ? leaves(p,clocks.y) : 0.;
  vec3 color = vec3(0.);
  vec3 hem = vec3(0.);
  if(extra > 0.){
    float spark = genres.x > 0. ? smoothstep(.15,.82,p.x+.26*sin(clocks.x*2.)) : 0.;
    color = genres.x*mix(vec3(.20,.47,.93),vec3(.85,.36,.23),.62*spark)
        + genres.y*vec3(.43,.75,.22) + genres.z*vec3(.06,.85,1.05)
        + genres.w*vec3(1.06,.22,.14) + styles.x*vec3(1.,.48,.12)
        + styles.y*vec3(1.12,.12,.51) + styles.z*vec3(.60,.9,.09);
    hem = genres.x*mix(vec3(.75,1.15,1.73),vec3(1.78,1.13,.85),spark)
        + genres.y*vec3(1.64,1.55,.56) + genres.z*vec3(.51,1.73,1.77)
        + genres.w*vec3(2.,.87,.44) + styles.x*vec3(1.95,1.38,.61)
        + styles.y*vec3(1.88,.63,1.26) + styles.z*vec3(1.49,1.72,.42);
  }
  float rT0=3.*timeAngle+6.28318530718*773./960.;
  float rC0=0.,rS0=0.,rS20=0.,rU0=0.;
  if(baseWeight>0. && ambient<=0.){
    rC0=cos(rT0);rS0=sin(rT0);rS20=sin(2.*rT0);
    float shear0=.14+.13*cos(3.9*p.x+rT0);
    float bend0=.038*sin(6.6*p.x+2.7*p.y-rT0)+.014*sin(13.*p.x+4.4*p.y+rT0);
    rU0=p.x+shear0*(p.y-.50)+bend0;
  }
  float elCos=0.,elWarp=0.,elSin17=0.,elSinPh=0.,elSin65=0.,elCos48=0.,elSin14=0.;
  if(electronic>0.){
    elCos=.10+.052*cos(phase);
    elWarp=.055*(p.y-.48)*sin(4.2*p.x-2.*phase);
    elSin17=.182*sin(phase+.17);
    elSinPh=.53*sin(phase);
    elSin65=.073*sin(phase-.65);
    elCos48=.48*cos(phase);
    elSin14=.038*sin(phase+1.4);
  }
  float latY=0.,latSin17=0.,latDy=0.,latSinT=0.,latCosT=0.,latSin14=0.,latGlanceShift=0.;
  if(latinWeight>0.){
    latY=(p.y-.112)/1.31;
    latSin17=.182*sin(timeAngle+.17);
    latDy=.073*sin(timeAngle-.65);
    latSinT=.53*sin(timeAngle);
    latCosT=.48*cos(timeAngle);
    latSin14=.038*sin(timeAngle+1.4);
    latGlanceShift=.47*sin(timeAngle-.4);
  }
  vec3 energy=vec3(0.);
  const int samples=20;
  for(int i=0;i<samples;i++){
    float z=(float(i)+.5)/float(samples);
    // Skip geometry for zero-weight genres, including during interrupted blends.
    float offset=0.;
    float x,curl;
    if(electronic>0.){
      x=p.x+(z-.45)*elCos+elWarp;
      float sx=x-elSin17;
      // Same crossing folds and lateral drift as the Electronic artwork.
      float front=.14+.24*sx+.069*sin(5.4*sx+.72+elSinPh)+elSin65;
      float back=.355-.26*sx+.048*sin(7.*sx-.5+elCos48)+elSin14;
      float farSide=smoothstep(.15,.83,z);
      float crest=mix(.19+1.04*front,.36+.91*back,farSide);
      curl=9.6*x+2.42*sin(4.6*x-2.*phase+1.32*z)+1.85*z-2.*phase;
      crest+=(.041+.015*farSide)*sin(curl)+.025*sin(8.4*x+z*2.6+phase);
      offset=electronic*(crest-p.y);
    }
    float nearSide;
    if(hip>0.){
      nearSide=smoothstep(.18,.82,z);
      float ring=mix(.40,1.205,nearSide)+mix(.037*cap,.020*push,nearSide);
      ring+=.024*sin(7.*z+2.*normal.x)+.015*(push-fall)*normal.y;
      offset+=hip*(ring-radial)*.56;
    }
    vec2 left,right;
    float ld,rd;
    if(pop>0.){
      vec2 samplePoint=vec2(p.x+(z-.5)*.045,originalY+(z-.5)*.031);
      float v1=samplePoint.y-ly,v2=samplePoint.y-ry;
      left=vec2((samplePoint.x-lx+.24*v1)/(.345+.035*lift),v1/.177);
      right=vec2((samplePoint.x-rx-.36*v2)/.38,v2/(.18+.023*lift));
      ld=length(left)-1.; rd=length(right)-1.;
      float joint=max(.56-abs(ld-rd),0.);
      float contour=min(ld,rd)-joint*joint/2.24;
      float haloDistance=-contour*.245;
      offset+=pop*haloDistance;
    }
    float sideZ=0.,glancing=0.;
    if(latinWeight>0.){
      sideZ=smoothstep(.29,.72,z);
      float sheetU=p.x+.055*(z-.5);
      float latinsx=sheetU-latSin17;
      float latinfront=.14+.24*latinsx+.069*sin(5.4*latinsx+.72+latSinT)+latDy;
      float latinback=.355-.26*latinsx+.048*sin(7.*latinsx-.5+latCosT)+latSin14;
      float latD=(mix(latinback,latinfront,sideZ)-latY)*1.31;
      offset+=latinWeight*latD;
      glancing=.22+.58*sq(sin(3.14159265*(.03+.81*sheetU)+latGlanceShift));
    }

    float light=0., fiber=0.;
    if(extra>0.) offset += genreSurface(p,z,light,fiber)-extra*p.y;
    float h=offset;
    if(baseWeight>0.){
      float ridge;
      energy+=baseWeight*ribbonEval(p,z,ambient/baseWeight,baseWeight,offset,rT0,rC0,rS0,rS20,rU0,ridge);
      h+=baseWeight*ridge;
    }
    if(extra>0.){
      float inv=1./extra;
      energy+=genreLight(h,z,light*inv,fiber*inv,color,hem)*(1.-.68*foliage);
    }
    if(electronic>0.){
        float beam=x+.030*sin(8.2*x+2.8*z-phase)+h*(.14*sin(4.*x+phase)+.12*z);
        float flute=.5+.5*cos(31.*beam+2.25*sin(8.6*beam+phase)+3.6*z-2.*phase);
        float filament=.5+.5*sin(76.*beam+3.1*sin(17.*beam-phase)+1.65*z);
        float traveling=.5+.5*cos(7.6*x-3.*phase+2.9*z+1.15*sin(3.1*x+phase+z));
        float facet=pow(.5+.5*cos(curl-.55),1.6);
        float glint=sq(traveling)*(.25+1.22*facet);
        float depth=.07+.93*exp(-sq((z-.14)/.17))+.89*exp(-sq((z-.84)/.19));
        float reach=smoothstep(-.032,.034,h)*exp(-max(0.,h)/(.108+.082*traveling));
        float hem=exp(-sq(h/(.017+.016*(1.-facet))));
        float hot=exp(-sq((h-.009)/.012));
        float halo=exp(-sq(h/.104));
        vec3 base=vec3(1.04,.086,.30)*halo*.77;
        vec3 shafts=vec3(1.64,.27,.57)*reach*(.14+.52*flute*flute+.23*pow3(filament))*(.50+.78*traveling);
        vec3 edge=mix(vec3(1.82,.33,.61),vec3(2.53,1.17,.92),glint/(.35+glint));
        energy+=electronic*3.18*depth*(base+shafts+edge*hem*(.37+.65*glint)+vec3(2.9,1.71,1.33)*hot*glint*.64);

    }
    if(hip>0.){
    float edgeLight=clamp(.24+.78*direct+.22*normal.y,0.,1.);
    float bounceGlow=.68+.41*push+.11*(push-fall);
    float highlight=exp(-sq((h-.008)/(.011+.012*edgeLight)));
    float copperEdge=exp(-sq(h/(.04+.013*nearSide)));
    float redAtmosphere=exp(-sq((h+.025)/.099));
    float volume=.12+.98*exp(-sq((z-.14)/.18))+.92*exp(-sq((z-.85)/.20));
    vec3 copper=vec3(1.36,.34,.133)*copperEdge*(.32+.81*edgeLight)
       +vec3(2.07,1.05,.51)*highlight*(.14+.91*edgeLight)
       +vec3(.60,.105,.085)*redAtmosphere*(.35+.40*edgeLight);

      energy+=hip*2.62*volume*bounceGlow*copper;
    }
    if(pop>0.){
    float cool=smoothstep(-.30,.30,ld-rd);
    vec3 pearl=mix(vec3(1.75,1.08,1.62),vec3(.99,1.03,1.92),cool);
    vec3 lilac=mix(vec3(.94,.33,1.14),vec3(.42,.33,1.12),cool);
    float bloom=exp(-2.6*sq(h/.245)),rim=exp(-24.*sq(h/.245-.035));
    float echo=exp(-16.*sq(h/.245+.23));
    float shade=1.-.56*smoothstep(.04,.20,h);
    float angular=mix(.76+.24*clamp(-left.x-.6*left.y,-1.,1.),.76+.24*clamp(right.x-.6*right.y,-1.,1.),cool);
    float ray=exp(-max(0.,h)/.13)*smoothstep(-.045,.055,h);
    float fluting=.5+.5*cos(25.*p.x+8.*z+2.6*sin(8.*p.x+2.*originalY+2.*approach)+2.5*lift);
    float curtain=.12*fluting*fluting*ray;
    vec3 opal=shade*angular*(lilac*(.50*bloom+.18*echo+curtain)+pearl*(.39*rim+.095*echo));
    vec2 sideLeft=left/max(.001,length(left));
    vec2 sideRight=right/max(.001,length(right));
    vec2 normal=mix(sideLeft,sideRight,cool);
    float incidence=dot(glintDirection,normal);
    float travelingGlint=smoothstep(-.12,.96,incidence);
    opal+=(.40*travelingGlint-.09)*(pearl*.72*rim+lilac*.39*bloom);
    opal+=vec3(.103,.057,.18)*exp(-sq((originalY-.18)/.40));

      energy+=pop*opal;
    }
    if(latinWeight>0.){
    float high=1.-smoothstep(.0,.83,latY);
    float silkBody=.17+.83*high;
    float density=.14+1.18*exp(-sq((z-.16)/.22))+1.36*exp(-sq((z-.84)/.21));
    float lip=mix(.046,.070,sideZ);
    float shine=exp(-sq((h-lip)/mix(.072,.086,sideZ)));
    float air=exp(-sq((h-.046)/.22));
    float notch=exp(-sq((h+.002)/mix(.036,.054,sideZ)));
    float facing=.48+.60*glancing;
    vec3 silkGold=vec3(1.48,.926,.316);
    vec3 champagne=vec3(2.07,1.58,.81);
    vec3 bronze=vec3(.62,.333,.132);
    float skyWash=(.28+.17*glancing)*silkBody*(1.-smoothstep(.38,.75,latY));
    vec3 latin=skyWash*mix(bronze,silkGold,.56*high);
    latin+=density*facing*(.81*shine*champagne+.39*air*silkGold)*mix(.56,1.,sideZ);
    latin*=1.-notch*mix(.30,.49,sideZ);

      energy+=latinWeight*latin;
    }
  }
  energy/=float(samples);
  // Follow a single foreground contour so neighbouring depths do not
  // cancel the narrow reflected crests below the main curtain.
  float echo=genres.z+styles.y+styles.z;
  if(echo>.0001){
    float light, fiber;
    float ridge=genreSurface(p,.78,light,fiber)/extra;
    float d=p.y-mix(.53,ridge,.68);
    float frequency=dot(vec3(genres.z,styles.y,styles.z),vec3(112.,92.,75.))/echo;
    float row=d*frequency+1.35*sin(17.*d+2.*phase+5.*p.x)+.52*fiber;
    float pulse=.5+.5*cos(row);
    float train=pow(pulse,2.4)*smoothstep(-.016,.09,d)*exp(-max(0.,d)*5.6);
    energy+=color*echo*train*.87;
  }
  if(styles.x>0.){
    float pivot=.5+.33*sin(2.*clocks.z);
    float angle=atan(p.x-pivot,.12+abs(.58-p.y));
    float fan=pow8(abs(cos(4.*angle+3.*clocks.z)));
    energy+=styles.x*vec3(.58,.29,.08)*fan*exp(-sq((p.y-.32)/.2));
  }

  if(electronic>0.){
    // Fainter refracted waves are densest underneath the main curtain.
    float v=p.y-.135-.045*sin(4.7*p.x+phase);
    float middle=smoothstep(.22,.40,v)*(1.-smoothstep(.59,.79,v));
    float glow=.22+.58*sq(sin(3.141593*(.03+.81*p.x)+.47*sin(phase-.4)));
    float warp=sin(6.7*p.x+v*9.+.60*cos(phase))+.49*sin(14.1*p.x-13.*v+.76*sin(phase+.8));
    float wave=sin(79.*v+3.4*sin(15.*v+.9*sin(phase))+2.75*warp+phase+1.1*sin(phase-.38));
    float ripple=middle*glow*(.13+.13*wave+.15*pow5(max(0.,wave)));
    energy+=electronic*(ripple*vec3(1.40,.24,.63)+vec3(.10,.012,.042)*middle);

  }
  if(hip>0.){
  float dome=exp(-sq(r/(.258+.014*cap)));
  float cup=1.-smoothstep(.245+.022*cap,.32+.020*cap,r);
  float ribs=.5+.5*cos(31.8*radial-.70*push);
  float coneside=(.12+.40*pow(ribs,2.4))*side;
  float pulseFront=smoothstep(.01,.90,push);
  float directional=.35+.65*max(0.,direct);
  float engraving=exp(-sq((radial-.88)/.20))*smoothstep(.25,.69,r);
  vec3 relief=vec3(.26,.088,.071)*exp(-sq((r-.62)/.78))
      +vec3(.45,.14,.064)*coneside*(.53+.78*directional)
      +vec3(1.18,.44,.17)*side*pulseFront*(.40+.65*directional)
      +vec3(.93,.43,.22)*pulseFront*engraving*pow4(ribs)
      +vec3(.32,.18,.15)*dome*(.24+.52*cap)*(.65+.2*normal.y);
  float mirror=exp(-sq((r-.31-.034*cap)/.019))*max(0.,-.93*normal.x+.24*normal.y);
  relief+=vec3(.99,.52,.30)*mirror*(.80+.19*cap);
  relief*=1.-cup*.31;

  energy+=hip*relief;
  // The apex flexes while the luminous shoulder rolls away from it.
  energy*=1.-hip*.76*cup;

  }
  if(latinWeight>0.)
  {
    float v=(p.y-.112)/1.31;
    float upper=1.-smoothstep(0.,.83,v);
    float middle=smoothstep(.14,.33,v)*(1.-smoothstep(.53,.77,v));
    float glow=.22+.58*sq(sin(3.141593*(.03+.81*p.x)+.47*sin(timeAngle-.4)));
    float row=94.*v+3.4*sin(15.*v+.9*sin(timeAngle));
    float warp=sin(6.7*p.x+9.*v+.60*cos(timeAngle))+.49*sin(14.1*p.x-13.*v+.76*sin(timeAngle+.8));
    float wave=sin(row+2.75*warp+timeAngle+1.1*sin(timeAngle-.38));
    float reflection=middle*glow*(.091*wave+.076*pow7(max(0.,wave)));
    energy+=latinWeight*(vec3(.125,.076,.044)*upper+vec3(1.18,.81,.39)*reflection);
  }

  if(ambient>0.){
    float exposure=.50+.50*smoothstep(.015,.30,dot(energy,vec3(.25,.6,.15)));
    energy+=ambient*exposure*tideLight(p);
  }
  // Square-root encoding preserves the dark folds on RGBA8 devices.
  gl_FragColor=vec4(sqrt(max(lightOnFolds(energy),vec3(0.))*.125),1.);
}
`;

// Combine both fields in linear light before extracting their shared bloom.
const mergeCurtains = `
uniform sampler2D distantMap;
uniform float distantWeight;
vec3 combine(vec3 front, vec2 point){
  if(distantWeight<=0.) return 8.*front*front;
  vec3 back=texture2D(distantMap,vec2(point.x,point.y/${distantHeight})).rgb;
  return 8.*(front*front+distantWeight*back*back);
}
`;

export const highlights = `
precision highp float;
varying vec2 uv;
uniform sampler2D source;
${mergeCurtains}
void main(){
  vec3 v=texture2D(source,uv).rgb;
  vec3 e=combine(v,uv);
  gl_FragColor=vec4(.25*e*smoothstep(.15,.83,dot(e,vec3(.36,.52,.12))),1.);
}
`;

export const blur = `
precision highp float;
varying vec2 uv;
uniform sampler2D source;
uniform vec2 direction;
void main(){
  vec3 b=.22702703*texture2D(source,uv).rgb;
  for(int i=-1;i<=1;i+=2){
    vec2 d=float(i)*direction;
    b+=.31621622*texture2D(source,uv+1.3846154*d).rgb;
    b+=.07027027*texture2D(source,uv+3.2307692*d).rgb;
  }
  gl_FragColor=vec4(b,1.);
}
`;

export const overhead = `
precision highp float;
varying vec2 uv;
uniform sampler2D farGlow;
void main(){
  float x=uv.x*1.05-.1;
  vec3 illumination=vec3(0.);
  for(int j=0;j<5;j++){
    float depth=(float(j)+.5)/5.;
    float spread=.10+.12*depth;
    float y=.19+.65*depth;
    float yw=.64+.60*sin(3.141593*depth);
    float cx=x-.085*depth;
    vec3 row=texture2D(farGlow,vec2(cx-2.*spread,y)).rgb*.13002875
            +texture2D(farGlow,vec2(cx-spread,y)).rgb*.60049558
            +texture2D(farGlow,vec2(cx,y)).rgb
            +texture2D(farGlow,vec2(cx+spread,y)).rgb*.60049558
            +texture2D(farGlow,vec2(cx+2.*spread,y)).rgb*.13002875;
    illumination+=row*yw;
  }
  vec3 val=illumination*(.095*4.);
  gl_FragColor=vec4(sqrt(max(val,vec3(0.))*.2),1.);
}
`;

export const compose = `
precision highp float;
varying vec2 uv;
uniform sampler2D hdr,nearGlow,farGlow,overheadMap;
uniform float phase;
uniform vec3 skyTint;
uniform float morph;
${loadingSweep}
${mergeCurtains}
float waveSin(float normalOffset,float electronicOffset){
  float w=mix(morph,smoothstep(0.,1.,morph),.24);
  return mix(sin(3.*phase+6.28318530718*773./960.+normalOffset),sin(phase+6.28318530718*270./2880.+electronicOffset),w);
}
float sq(float x){return x*x;}

// Diffuse light arriving at the top from the moving curtain below (precomputed 1D map).
vec3 overhead(float x){
  vec3 ov=texture2D(overheadMap,vec2((x+.1)/1.05,.5)).rgb;
  return 5.*ov*ov;
}

void main(){
  vec2 point=vec2(uv.x,1.-uv.y);
  float tint=smoothstep(.025,.993,morph);
  vec3 scene=combine(texture2D(hdr,point).rgb,point);
  vec3 halo=.52*texture2D(nearGlow,point).rgb+.90*texture2D(farGlow,point).rgb;
  halo*=4.*mix(vec3(1.16,.71,.64),vec3(1.07,.83,.97),tint);
  float mask=smoothstep(.0,.22,point.y);
  vec3 radiance=scene+halo;
  // Keep the colour of the crests when the loading light reaches its peak.
  float exposure=1.+.18*dot(radiance,vec3(.35,.50,.15));
  vec3 light=(1.-exp(-radiance/exposure))*mask;

  float x=.5+(point.x-.5)*.81-point.y*.19;
  vec3 incoming=overhead(x);
  float strength=dot(incoming,vec3(.35,.50,.15));
  float falloff=exp(-point.y*(3.25+.70*(1.-point.x)))*(1.-smoothstep(.31,.60,point.y));
  float opening=.53+.56*exp(-sq((point.x-.65+.24*point.y)/.62));
  vec3 skyColor=mix(vec3(1.34,.40,.085),vec3(.94,.24,.44),tint);
  vec3 sky=(skyColor*(.23+.98*strength)+.40*incoming)*falloff*opening;
  float axis=.66+.21*waveSin(1.1207963,1.1207963)-point.y*.70;
  float crown=exp(-sq((point.x-axis)/.37)-sq((point.y-.012)/.235));
  sky+=mix(vec3(1.05,.48,.12),vec3(.84,.29,.42),tint)*(.18+.64*strength)*crown;

  // Light from the crest grazes the header in two wide, overlapping arcs.
  float arch=.086+.062*waveSin(3.9*point.x+.7707963,3.9*point.x+.7707963)+.035*(-waveSin(-6.6*point.x,-6.6*point.x));
  float veil=exp(-sq((point.y-arch)/.143));
  float left=exp(-sq((point.x-.18-.11*waveSin(1.9207963,1.9207963))/.35));
  float right=exp(-sq((point.x-.87-.085*sin(phase))/.28));
  float reflection=(left*(.59+.19*waveSin(.65,.65))+right*(.48+.17*waveSin(.6707963,.6707963)));
  vec3 bounce=mix(vec3(1.25,.39,.09),vec3(.93,.27,.46),tint);
  sky+=veil*reflection*(.39+.74*strength)*(bounce+.23*incoming);
  sky*=skyTint*.72;
  // Carry a little diffused colour below the last ridge, even on quiet waves.
  sky+=incoming*.35*smoothstep(.51,.82,point.y);
  if(loading>0.) sky*=1.+.67*sweepAt(point,0.);
  sky/=1.+.52*dot(sky,vec3(.35,.50,.15));
  light+=(1.-light)*(1.-exp(-sky));
  vec3 floorColor=vec3(3.,3.,4.)/255.;
  float dither=fract(52.9829189*fract(dot(gl_FragCoord.xy,vec2(.06711056,.00583715))))-.5;
  float noiseMask=max(mask,smoothstep(.002,.055,max(sky.r,sky.g)));
  // Fade the floor and dither too, so no grey edge meets the next section.
  float fade=1.-smoothstep(.93,1.,point.y);
  gl_FragColor=vec4(fade*(floorColor+(1.-floorColor)*light+1.45*dither*noiseMask/255.),1.);
}
`;
